import { readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261128000006";
const NAME = `${VERSION}_live_run_cancellation.sql`;
const COUNT = 187;
const PRIOR_VERSION = "20261128000005";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const SIGNATURE = "private.cancel_live_run_v1(uuid,uuid,uuid)";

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

function runCli(args, connectionString) {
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

async function inspect(connectionString, ca, expectedApplied) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-live-run-cancellation-push-guard" });
  try {
    await client.connect();
    const row = (await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as function_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as function_owner,
      case when to_regprocedure($1) is null then false else has_function_privilege('noitra_web',$1,'EXECUTE') end as web_allowed,
      case when to_regprocedure($1) is null then false else not has_function_privilege('noitra_worker',$1,'EXECUTE') end as worker_denied,
      case when to_regprocedure($1) is null then false else not has_function_privilege('authenticated',$1,'EXECUTE') end as authenticated_denied,
      case when to_regprocedure($1) is null then false else not has_function_privilege('anon',$1,'EXECUTE') end as anon_denied,
      exists(select 1 from pg_trigger t join pg_proc p on p.oid=t.tgfoid join pg_class c on c.oid=t.tgrelid
        join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname='run_lanes'
          and p.proname='request_execution_lane_sibling_cancellation' and not t.tgisinternal and t.tgenabled='O') as cancellation_trigger_enabled,
      case when to_regprocedure($1) is null then true else
        position('reservations' in lower(pg_get_functiondef($1::regprocedure)))=0
        and position('budget_accounts' in lower(pg_get_functiondef($1::regprocedure)))=0 end as holds_not_mutated`, [SIGNATURE])).rows[0];
    const expectedCount = expectedApplied ? COUNT : COUNT - 1;
    const expectedVersion = expectedApplied ? VERSION : PRIOR_VERSION;
    if (row.database_name !== "postgres" || row.database_role !== "postgres"
      || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== expectedCount || row.latest_version !== expectedVersion
      || row.function_present !== expectedApplied) fail(expectedApplied ? "HOSTED_MIGRATION_POSTCHECK_FAILED" : "HOSTED_BASELINE_CHANGED");
    if (expectedApplied && (row.function_owner !== "noitra_rpc_owner" || row.web_allowed !== true
      || row.worker_denied !== true || row.authenticated_denied !== true || row.anon_denied !== true
      || row.cancellation_trigger_enabled !== true || row.holds_not_mutated !== true)) {
      fail("HOSTED_PRIVILEGE_OR_CANCELLATION_POSTCHECK_FAILED");
    }
    return { serverVersion: row.server_version, migrationCount: Number(row.migration_count), latestVersion: row.latest_version };
  } finally { await client.end(); }
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  const before = await inspect(connectionString, ca, false);
  runCli(["db", "push", "--dry-run"], connectionString);
  const beforePush = await inspect(connectionString, ca, false);
  if (beforePush.latestVersion !== before.latestVersion || beforePush.migrationCount !== before.migrationCount) {
    fail("HOSTED_BASELINE_CHANGED_BEFORE_PUSH");
  }
  runCli(["db", "push"], connectionString);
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
