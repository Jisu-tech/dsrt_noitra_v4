import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 182;
const BASELINE_VERSION = "20261128000001";
const VERSIONS = ["20261128000002", "20261128000003"];
const MIGRATIONS = [
  "20261128000002_execution_data_classification_dispatch_proof.sql",
  "20261128000003_execution_node_route_authorization_v1.sql",
];
const AUTH_RPC = "private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)";
const FIT_RPC = "private.verify_future_input_token_fit_v1(uuid,jsonb,jsonb,jsonb,jsonb,jsonb,jsonb)";
const CLI_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function databaseTarget() {
  const configured = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (configured !== REF || confirmation !== REF || !connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const user = decodeURIComponent(url.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && user === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}

function workerDatabaseTarget() {
  const connectionString = process.env.WORKER_DATABASE_URL;
  if (!connectionString) fail("WORKER_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const user = decodeURIComponent(url.username).toLowerCase();
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || pooler)
    || user !== (pooler ? `noitra_worker_login.${REF}` : "noitra_worker_login")
    || (pooler && url.port !== "5432")) fail("WORKER_DATABASE_URL_TARGET_INVALID");
  return connectionString;
}

function runCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CLI_HOME },
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (result.error || result.status !== 0) {
    const password = new URL(connectionString).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(connectionString, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  if (found.length !== MIGRATIONS.length || found.some((name, index) => name !== MIGRATIONS[index])) {
    fail("UNEXPECTED_MIGRATION_SET");
  }
}

async function main() {
  const { connectionString, caFile } = databaseTarget();
  const workerUrl = workerDatabaseTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));

  const admin = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-execution-node-route-push-baseline" });
  let connected = false;
  try {
    phase = "baseline_check";
    await admin.connect(); connected = true;
    const baseline = await admin.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as authorization_rpc_absent`, [AUTH_RPC]);
    const row = baseline.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.authorization_rpc_absent !== true) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  } finally { if (connected) await admin.end(); }

  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], connectionString);
  phase = "migration_apply";
  runCli(["db", "push"], connectionString);

  const post = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-execution-node-route-push-postcheck" });
  connected = false;
  try {
    phase = "post_push_check";
    await post.connect(); connected = true;
    const result = await post.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as authorization_rpc,
      to_regprocedure($2) is not null as future_fit_verifier,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_execute,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      (select p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as empty_search_path,
      (select count(*)::integer=2 from supabase_migrations.schema_migrations where version=any($3::text[])) as both_migrations_applied`,
    [AUTH_RPC, FIT_RPC, VERSIONS]);
    const row = result.rows[0];
    const checks = ["authorization_rpc", "future_fit_verifier", "worker_execute", "web_denied",
      "authenticated_denied", "anon_denied", "empty_search_path", "both_migrations_applied"];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 2 || row.latest_version !== VERSIONS[1]
      || row.rpc_owner !== "noitra_rpc_owner" || checks.some((key) => row[key] !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
  } finally { if (connected) await post.end(); }

  const worker = new Client({ connectionString: workerUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-execution-node-route-worker-rpc-check" });
  connected = false;
  try {
    phase = "worker_rpc_runtime_check";
    await worker.connect(); connected = true;
    const identity = await worker.query(`select current_database() as db,current_user as role,
      has_function_privilege(current_user,$1,'EXECUTE') as can_call`, [AUTH_RPC]);
    if (identity.rows[0].db !== "postgres" || identity.rows[0].role !== "noitra_worker_login"
      || identity.rows[0].can_call !== true) fail("WORKER_RPC_IDENTITY_CHECK_FAILED");
    let expectedInvalidRequest = false;
    try { await worker.query(`select private.authorize_execution_node_route_job_v1(null::uuid,null::uuid,null::uuid,null::bigint)`); }
    catch (error) { expectedInvalidRequest = error?.code === "P0001" && error?.message === "EXECUTION_NODE_ROUTE_AUTHORIZATION_REQUEST_INVALID"; }
    if (!expectedInvalidRequest) fail("WORKER_RPC_INVALID_REQUEST_PROBE_FAILED");
  } finally { if (connected) await worker.end(); }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: "17.12", migrationCount: BASELINE_COUNT + 2,
    migrationsApplied: VERSIONS, authorizationRpcOwner: "noitra_rpc_owner", workerOnlyExecute: true,
    workerRuntimeProbe: "expected_invalid_request", secretValuesReturned: false })}\n`);
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z_]{1,32}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_. /-]{1,220})?$/u.test(error.message)
    ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "EXECUTION_NODE_ROUTE_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
