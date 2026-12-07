import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const MIGRATION = "20261130000013_add_together_byok_catalog_provider.sql";
const VERSION = MIGRATION.slice(0, 14);
const PRIOR_VERSION = "20261130000012";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  if (ref !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (typeof urlText !== "string" || !urlText) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  const validTarget = url.hostname === `db.${REF}.supabase.co`
    || url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432";
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres" || !validTarget) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText };
}

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const significant = lines.map((line, index) => ({ text: line.trim().toLowerCase(), index }))
    .filter(({ text }) => text && !text.startsWith("--"));
  if (significant[0]?.text !== "begin;" || significant.at(-1)?.text !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  lines.splice(significant.at(-1).index, 1);
  lines.splice(significant[0].index, 1);
  return lines.join("\n");
}

function runCli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"],
  { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE } });
  if (result.error || result.status !== 0) {
    const password = new URL(urlText).password;
    let detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
      .replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(urlText, "[redacted]");
    if (password) detail = detail.replaceAll(password, "[redacted]");
    detail = detail.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u)
      .map((line) => line.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const migrations = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== MIGRATION) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function main() {
  const { ref, urlText } = target();
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (typeof caFile !== "string" || !caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(resolve("supabase/migrations", MIGRATION), "utf8");
  const body = migrationBody(source);
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, query_timeout: 15_000, application_name: "noitra-together-catalog-migration" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const baseline = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      exists(select 1 from public.registry_providers where provider_key='together') as provider_present,
      (select count(*)::integer from public.credential_handles) as credential_count,
      (select count(*)::integer from public.registry_effective_route_bindings) as byok_binding_count`);
    const before = baseline.rows[0];
    if (before.db !== "postgres" || before.role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== 217 || before.latest !== PRIOR_VERSION || before.provider_present
      || Number(before.credential_count) !== 0 || Number(before.byok_binding_count) !== 0) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='20s'; set local idle_in_transaction_session_timeout='30s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:together-catalog-provider',0))");
    await client.query(body);
    const qualified = await client.query("select display_name from public.registry_providers where provider_key='together'");
    if (qualified.rows.length !== 1 || qualified.rows[0].display_name !== "Together AI") {
      throw new Error("MIGRATION_ROLLBACK_QUALIFICATION_FAILED");
    }
    await client.query("rollback");
    transactionOpen = false;
    const rolledBack = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      exists(select 1 from public.registry_providers where provider_key='together') as provider_present`);
    if (Number(rolledBack.rows[0].migration_count) !== 217 || rolledBack.rows[0].latest !== PRIOR_VERSION
      || rolledBack.rows[0].provider_present) throw new Error("MIGRATION_ROLLBACK_DID_NOT_RESTORE_BASELINE");

    await mkdir(CACHE, { recursive: true });
    runCli(["db", "push", "--dry-run"], urlText);
    runCli(["db", "push"], urlText);

    const after = await client.query(`select current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      (select count(*)::integer from public.registry_providers where provider_key='together'
        and display_name='Together AI') as provider_count,
      (select count(*)::integer from public.credential_handles) as credential_count,
      (select count(*)::integer from public.registry_effective_route_bindings) as byok_binding_count`);
    const row = after.rows[0];
    if (Number(row.migration_count) !== 218 || row.latest !== VERSION || Number(row.provider_count) !== 1
      || Number(row.credential_count) !== 0 || Number(row.byok_binding_count) !== 0) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.server_version,
      migrationCount: Number(row.migration_count), latestMigration: row.latest,
      togetherCatalogProviderRegistered: true, credentialsAndExecutableRouteBindingsCreated: false,
      rollbackQualification: "passed", releaseGateChanged: false })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

await main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_TOGETHER_PROVIDER_PUSH_FAILED";
  process.stderr.write(`${/^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message)
    ? message : "HOSTED_TOGETHER_PROVIDER_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
