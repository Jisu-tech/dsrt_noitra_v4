import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 184;
const BASELINE_VERSION = "20261128000003";
const VERSION = "20261128000004";
const MIGRATION = `${VERSION}_execution_node_route_failure_terminalization.sql`;
const RPC = "private.recover_expired_execution_node_route_jobs_v1(integer)";
const CLI_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function databaseTarget() {
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF
    || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText); const user = decodeURIComponent(url.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && user === `postgres.${REF}` && url.port === "5432")) ) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}

function workerTarget() {
  const urlText = process.env.WORKER_DATABASE_URL;
  if (!urlText) fail("WORKER_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText); const user = decodeURIComponent(url.username).toLowerCase();
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || pooler)
    || user !== (pooler ? `noitra_worker_login.${REF}` : "noitra_worker_login") || (pooler && url.port !== "5432")) {
    fail("WORKER_DATABASE_URL_TARGET_INVALID");
  }
  return urlText;
}

function runCli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CLI_HOME },
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const migrations = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (result.error || result.status !== 0) {
    const password = new URL(urlText).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(urlText, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  if (migrations.length !== 1 || migrations[0] !== MIGRATION) fail("UNEXPECTED_MIGRATION_SET");
}

async function main() {
  const { urlText, caFile } = databaseTarget(); const workerUrl = workerTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  const admin = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-route-terminalization-push-baseline" });
  let connected = false;
  try {
    phase = "baseline_check"; await admin.connect(); connected = true;
    const result = await admin.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as rpc_present,
      position('ExecutionFailed' in pg_get_functiondef(to_regprocedure($1)))=0 as old_reaper_present,
      not exists(select 1 from supabase_migrations.schema_migrations where version=$2) as migration_absent`, [RPC,VERSION]);
    const row = result.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".",1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || !row.rpc_present || !row.old_reaper_present || !row.migration_absent) {
      fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
  } finally { if (connected) await admin.end(); }

  phase = "migration_dry_run"; runCli(["db","push","--dry-run"],urlText);
  phase = "migration_apply"; runCli(["db","push"],urlText);

  const post = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-route-terminalization-push-postcheck" });
  connected = false;
  try {
    phase = "post_push_check"; await post.connect(); connected = true;
    const result = await post.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_execute,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      (select p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as empty_search_path,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.run_lanes'::regclass
        and t.tgname='request_execution_lane_sibling_cancellation' and not t.tgisinternal) as sibling_trigger,
      exists(select 1 from supabase_migrations.schema_migrations where version=$2) as migration_applied`, [RPC,VERSION]);
    const row = result.rows[0];
    const checks = ["rpc","worker_execute","web_denied","authenticated_denied","anon_denied","empty_search_path","sibling_trigger","migration_applied"];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".",1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT+1 || row.latest_version !== VERSION || row.rpc_owner !== "noitra_rpc_owner"
      || checks.some((key) => row[key] !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
  } finally { if (connected) await post.end(); }

  const worker = new Client({ connectionString: workerUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-route-terminalization-worker-probe" });
  connected = false;
  try {
    phase = "worker_rpc_runtime_check"; await worker.connect(); connected = true;
    const identity = await worker.query(`select current_database() db,current_user role,
      has_function_privilege(current_user,$1,'EXECUTE') can_call`, [RPC]);
    if (identity.rows[0].db !== "postgres" || identity.rows[0].role !== "noitra_worker_login" || !identity.rows[0].can_call) {
      fail("WORKER_RPC_IDENTITY_CHECK_FAILED");
    }
    let expectedInvalid = false;
    try { await worker.query("select private.recover_expired_execution_node_route_jobs_v1(0)"); }
    catch (error) { expectedInvalid = error?.code === "P0001" && error?.message === "INVALID_BATCH_SIZE"; }
    if (!expectedInvalid) fail("WORKER_RPC_INVALID_REQUEST_PROBE_FAILED");
  } finally { if (connected) await worker.end(); }
  process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: "17.12", migrationCount: BASELINE_COUNT+1,
    migrationApplied: VERSION, rpcOwner: "noitra_rpc_owner", workerOnlyExecute: true,
    workerRuntimeProbe: "expected_invalid_batch", secretValuesReturned: false })}\n`);
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z_]{1,32}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_. /-]{1,220})?$/u.test(error.message)
    ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "ROUTE_TERMINALIZATION_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
