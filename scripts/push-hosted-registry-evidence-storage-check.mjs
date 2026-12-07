import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const MIGRATION = "20261127000011_registry_evidence_storage_access_check.sql";
const VERSION = MIGRATION.slice(0, 14);
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const SIGNATURE = "private.assert_registry_evidence_storage_access_v1()";
let phase = "target_validation";

function cli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) {
    const base = args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED";
    const password = new URL(urlText).password;
    let safe = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
      .replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(urlText, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-4).join(" ").slice(0, 400);
    throw new Error(`${base}${detail ? `:${detail}` : ""}`);
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const migrations = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== MIGRATION) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function main() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF || !urlText || !caFile) throw new Error("HOSTED_TARGET_CONFIGURATION_INVALID");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432")) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-registry-evidence-storage-migration-check" });
  let connected = false;
  try {
    phase = "baseline_check";
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    const row = baseline.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.ledger_count) !== 173 || row.latest_version !== "20261127000010") {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
  } finally { if (connected) await client.end(); }
  phase = "cli_load_check";
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_dry_run";
  cli(["db", "push", "--dry-run"], urlText);
  phase = "migration_apply";
  cli(["db", "push"], urlText);
  phase = "post_push_connect";
  const verify = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-registry-evidence-storage-migration-post-check" });
  let verifyConnected = false;
  try {
    await verify.connect(); verifyConnected = true;
    phase = "post_push_audit";
    const result = await verify.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as function_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as function_owner,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_allowed,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('public',$1,'EXECUTE') as public_denied,
      exists(select 1 from supabase_migrations.schema_migrations where version=$2) as migration_applied`, [SIGNATURE, VERSION]);
    const actual = result.rows[0];
    if (actual.role !== "postgres" || Number(String(actual.server_version).split(".", 1)[0]) !== 17
      || Number(actual.ledger_count) !== 174 || actual.latest_version !== VERSION || actual.function_present !== true
      || actual.function_owner !== "postgres" || actual.worker_allowed !== true || actual.web_denied !== true
      || actual.authenticated_denied !== true || actual.public_denied !== true || actual.migration_applied !== true) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: actual.server_version,
      migrationCount: Number(actual.ledger_count), migrationApplied: true, workerOnlyFunctionExecution: true })}\n`);
  } finally { if (verifyConnected) await verify.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,400})?$/u.test(error.message)
    ? error.message : "HOSTED_REGISTRY_EVIDENCE_STORAGE_PUSH_FAILED";
  process.stderr.write(`${phase}:${message}\n`);
  process.exitCode = 1;
});
