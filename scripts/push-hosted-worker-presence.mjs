import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261129000001";
const NAME = `${VERSION}_worker_presence_readiness.sql`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (!caFile) fail("DATABASE_CA_FILE_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function cli(args, connectionString) {
  const cliPath = resolve("node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath, [cliPath, ...args, "--workdir", process.cwd(),
    "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const migrations = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== NAME) fail("UNEXPECTED_MIGRATION_SET");
}

async function inspect(connectionString, ca, applied) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-worker-presence-migration-guard" });
  try {
    await client.connect();
    const row = (await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('private.worker_presence') is not null as table_present,
      to_regprocedure('private.heartbeat_worker_presence_v1(uuid)') is not null as heartbeat_present,
      to_regprocedure('private.release_worker_presence_v1(uuid)') is not null as release_present,
      to_regprocedure('private.read_worker_availability_v1()') is not null as reader_present,
      case when to_regprocedure('private.heartbeat_worker_presence_v1(uuid)') is null then false
        else has_function_privilege('noitra_worker','private.heartbeat_worker_presence_v1(uuid)','EXECUTE') end as worker_heartbeat,
      case when to_regprocedure('private.release_worker_presence_v1(uuid)') is null then false
        else has_function_privilege('noitra_worker','private.release_worker_presence_v1(uuid)','EXECUTE') end as worker_release,
      case when to_regprocedure('private.read_worker_availability_v1()') is null then false
        else has_function_privilege('noitra_web','private.read_worker_availability_v1()','EXECUTE') end as web_read,
      case when to_regprocedure('private.read_worker_availability_v1()') is null then false
        else not has_function_privilege('authenticated','private.read_worker_availability_v1()','EXECUTE')
          and not has_function_privilege('anon','private.read_worker_availability_v1()','EXECUTE')
          and not has_function_privilege('noitra_worker','private.read_worker_availability_v1()','EXECUTE') end as public_denied,
      case when to_regprocedure('private.read_worker_availability_v1()') is null then null
        else (select pg_get_userbyid(p.proowner) from pg_proc p
          where p.oid=to_regprocedure('private.read_worker_availability_v1()')) end as function_owner`)).rows[0];
    const expectedCount = applied ? 201 : 200;
    const expectedVersion = applied ? VERSION : "20261128000019";
    if (row.database_name !== "postgres" || row.database_role !== "postgres"
      || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== expectedCount || row.latest_version !== expectedVersion
      || row.table_present !== applied || row.heartbeat_present !== applied || row.release_present !== applied
      || row.reader_present !== applied) fail(applied ? "HOSTED_MIGRATION_POSTCHECK_FAILED" : "HOSTED_BASELINE_MISMATCH");
    if (applied && (row.worker_heartbeat !== true || row.worker_release !== true || row.web_read !== true
      || row.public_denied !== true || row.function_owner !== "noitra_rpc_owner")) fail("HOSTED_PRIVILEGE_POSTCHECK_FAILED");
    return { serverVersion: row.server_version, migrationCount: Number(row.migration_count), latestVersion: row.latest_version };
  } finally { await client.end(); }
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  const before = await inspect(connectionString, ca, false);
  cli(["db", "push", "--dry-run"], connectionString);
  const dryRun = await inspect(connectionString, ca, false);
  if (dryRun.latestVersion !== before.latestVersion || dryRun.migrationCount !== before.migrationCount) {
    fail("HOSTED_BASELINE_CHANGED_BEFORE_PUSH");
  }
  cli(["db", "push"], connectionString);
  const after = await inspect(connectionString, ca, true);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, ...after, migration: NAME,
    dryRunSet: [NAME], applied: true, strictTls: true, privilegeChecks: "passed" })}\n`);
}

main().catch((error) => {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)
    ? error.message : "HOSTED_MIGRATION_PUSH_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
