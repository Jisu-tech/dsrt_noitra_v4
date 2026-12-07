import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const expectedProjectRef = "moikmkmowvizespxikas";
const migrationName = "20261127000009_add_openrouter_byok_catalog_provider.sql";
const migrationVersion = migrationName.slice(0, 14);
const expectedPriorVersion = "20261127000008";
const cacheHome = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let stage = "STARTUP";

function required(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name}_REQUIRED`);
  return value;
}

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmedRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = required(process.env.SUPABASE_DB_ADMIN_URL, "SUPABASE_DB_ADMIN_URL");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  const validHost = parsed.hostname === `db.${expectedProjectRef}.supabase.co`
    || parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${expectedProjectRef}`;
  if (ref !== expectedProjectRef || confirmedRef !== expectedProjectRef
    || !["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.pathname !== "/postgres"
    || !validHost || parsed.hostname.endsWith(".pooler.supabase.com") && parsed.port !== "5432") {
    throw new Error("PROJECT_OR_DATABASE_TARGET_MISMATCH");
  }
  return { ref, databaseUrl };
}

function bodyWithoutTransaction(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

function runCli(args, databaseUrl) {
  const cliEntry = resolve("node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath,
    [cliEntry, ...args, "--workdir", process.cwd(), "--db-url", databaseUrl, "--skip-vault", "--yes"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: cacheHome } });
  if (result.error) throw new Error("SUPABASE_CLI_START_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const stage = args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED";
    const password = new URL(databaseUrl).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(databaseUrl, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u)
      .map((line) => line.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${stage}${detail ? `:${detail}` : ""}`);
  }
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (found.length !== 1 || found[0] !== migrationName) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function main() {
  stage = "TARGET_VALIDATION";
  const { ref, databaseUrl } = target();
  stage = "TLS_CONFIGURATION";
  const caFile = required(process.env.NOITRA_DB_SSL_CA_FILE, "NOITRA_DB_SSL_CA_FILE");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  stage = "MIGRATION_READ";
  const migration = await readFile(resolve("supabase/migrations", migrationName), "utf8");
  const body = bodyWithoutTransaction(migration);
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, query_timeout: 10_000,
    application_name: "noitra-openrouter-provider-migration" });
  let connected = false;
  let transactionOpen = false;
  try {
    stage = "HOSTED_CONNECT";
    await client.connect();
    connected = true;
    stage = "HOSTED_BASELINE_QUERY";
    const before = await client.query(`select current_database() as database_name,
      current_user as database_role, current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      exists(select 1 from public.registry_providers where provider_key='openrouter') as provider_present`);
    const baseline = before.rows[0];
    process.stdout.write(`${JSON.stringify({ stage: "hosted_baseline_read", database: baseline.database_name,
      role: baseline.database_role, serverVersion: baseline.server_version,
      migrationCount: Number(baseline.migration_count), latestMigration: baseline.latest_migration,
      openRouterAlreadyPresent: baseline.provider_present })}\n`);
    if (baseline.database_name !== "postgres" || baseline.database_role !== "postgres"
      || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== 171 || baseline.latest_migration !== expectedPriorVersion
      || baseline.provider_present) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");

    stage = "ROLLBACK_QUALIFICATION";
    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='20s'; set local idle_in_transaction_session_timeout='30s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:openrouter-provider-migration',0))");
    await client.query(body);
    const qualified = await client.query(`select count(*)::integer as provider_count
      from public.registry_providers where provider_key='openrouter' and display_name='OpenRouter'`);
    if (qualified.rows[0]?.provider_count !== 1) throw new Error("MIGRATION_QUALIFICATION_FAILED");
    await client.query("rollback");
    transactionOpen = false;
    const rollback = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      exists(select 1 from public.registry_providers where provider_key='openrouter') as provider_present`);
    if (Number(rollback.rows[0]?.migration_count) !== 171
      || rollback.rows[0]?.latest_migration !== expectedPriorVersion || rollback.rows[0]?.provider_present) {
      throw new Error("MIGRATION_ROLLBACK_QUALIFICATION_FAILED");
    }

    stage = "MIGRATION_DRY_RUN";
    await mkdir(cacheHome, { recursive: true });
    runCli(["db", "push", "--dry-run"], databaseUrl);
    stage = "MIGRATION_PUSH";
    runCli(["db", "push"], databaseUrl);
    stage = "HOSTED_POSTCONDITION";
    const after = await client.query(`select current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      (select count(*)::integer from public.registry_providers where provider_key='openrouter'
        and display_name='OpenRouter') as provider_count`);
    const row = after.rows[0];
    if (Number(row.migration_count) !== 172 || row.latest_migration !== migrationVersion || row.provider_count !== 1) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.server_version,
      migrationCount: Number(row.migration_count), latestMigration: row.latest_migration,
      openRouterProviderRegistered: true, rollbackQualification: "passed" })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

await main().catch((error) => {
  const message = error instanceof Error ? error.message : "";
  const code = error && typeof error === "object" && "code" in error
    && typeof error.code === "string" && /^[A-Z0-9_]{2,10}$/u.test(error.code) ? error.code : null;
  process.stderr.write(/^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message)
    ? `${message}\n` : `${stage}_FAILED${code ? `:${code}` : ""}\n`);
  process.exitCode = 1;
});
