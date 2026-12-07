import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 245;
const BASELINE_VERSION = "20261204000004";
const MIGRATIONS = [
  "20261204000042_execution_node_artifact_identity.sql",
  "20261204000043_evaluated_result_publication_queue.sql",
];
const IDENTITY_RPC = "private.read_execution_node_artifact_identity_v1(uuid,uuid,uuid,bigint)";
const CLAIM_RPC = "private.claim_evaluated_result_publication_job_v1(integer)";
let phase = "configuration";

function fail(code) { throw new Error(code); }

function databaseUrl(name, expectedUser) {
  const value = process.env[name];
  if (!value) fail(`${name}_REQUIRED`);
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== expectedUser) {
    fail(`${name}_TARGET_INVALID`);
  }
  return value;
}

function adminDatabaseUrl() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF
    || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  return databaseUrl("SUPABASE_DB_ADMIN_URL", `postgres.${REF}`);
}

function runCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1",
      SUPABASE_HOME: "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase" },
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

function migrationBody(source) {
  const sql = source.replace(/^\uFEFF/u, "").trim().replace(/^(?:--[^\r\n]*\r?\n)+/u, "");
  if (!/^begin;[\s\S]*commit;$/iu.test(sql)) fail("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  return sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
}

async function main() {
  const adminUrl = adminDatabaseUrl();
  const workerUrl = databaseUrl("WORKER_DATABASE_URL", `noitra_worker_login.${REF}`);
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  const bodies = await Promise.all(MIGRATIONS.map(async (name) => migrationBody(
    await readFile(resolve("supabase/migrations", name), "utf8"))));

  const admin = new Client({ connectionString: adminUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-evaluated-publication-push-baseline" });
  let connected = false;
  try {
    phase = "baseline_check";
    await admin.connect(); connected = true;
    const baseline = await admin.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as identity_rpc_absent,
      to_regclass('private.evaluated_result_publication_jobs') is null as publication_queue_absent,
      (select count(*)::integer from private.evaluation_verifier_jobs where state='completed') as completed_verifier_jobs`,
    [IDENTITY_RPC]);
    const row = baseline.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.identity_rpc_absent !== true || row.publication_queue_absent !== true) {
      fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    if (Number(row.completed_verifier_jobs) !== 0) fail("PUBLICATION_BACKFILL_REQUIRES_REVIEW");

    phase = "rollback_qualification";
    await admin.query("begin");
    try {
      await admin.query("set local lock_timeout='5s'; set local statement_timeout='90s'");
      await admin.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted-qualification:evaluated-result-publication',0))");
      for (const body of bodies) await admin.query(body);
      const qualified = await admin.query(`select
        (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as identity_owner,
        (select p.prosecdef and p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as identity_isolated,
        has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_identity_execute,
        not has_function_privilege('noitra_web',$1,'EXECUTE') as web_identity_denied,
        not has_function_privilege('authenticated',$1,'EXECUTE') as browser_identity_denied,
        not has_function_privilege('anon',$1,'EXECUTE') as anon_identity_denied,
        (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as claim_owner,
        (select p.prosecdef and p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as claim_isolated,
        has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_claim_execute,
        not has_function_privilege('noitra_web',$2,'EXECUTE') as web_claim_denied,
        not has_function_privilege('authenticated',$2,'EXECUTE') as browser_claim_denied,
        not has_function_privilege('anon',$2,'EXECUTE') as anon_claim_denied,
        not has_table_privilege('noitra_worker','private.evaluated_result_publication_jobs','SELECT') as worker_table_denied,
        not has_table_privilege('noitra_web','private.evaluated_result_publication_jobs','SELECT') as web_table_denied,
        (select count(*)::integer=0 from private.evaluated_result_publication_jobs) as publication_queue_empty`,
      [IDENTITY_RPC, CLAIM_RPC]);
      if (Object.values(qualified.rows[0] ?? {}).some((value) => value !== true)) fail("HOSTED_ROLLBACK_QUALIFICATION_FAILED");
    } finally {
      phase = "rollback";
      await admin.query("rollback");
    }
  } finally { if (connected) await admin.end(); }

  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply";
  runCli(["db", "push"], adminUrl);

  const post = new Client({ connectionString: adminUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-evaluated-publication-push-postcheck" });
  connected = false;
  try {
    phase = "post_push_check";
    await post.connect(); connected = true;
    const result = await post.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as identity_rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as identity_owner,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as identity_worker_execute,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as identity_web_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as identity_browser_denied,
      to_regclass('private.evaluated_result_publication_jobs') is not null as publication_queue,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as publication_claim_owner,
      has_function_privilege('noitra_worker',$2,'EXECUTE') as publication_worker_execute,
      not has_function_privilege('noitra_web',$2,'EXECUTE') as publication_web_denied,
      not has_table_privilege('noitra_worker','private.evaluated_result_publication_jobs','SELECT') as worker_table_denied,
      (select count(*)::integer=0 from private.evaluated_result_publication_jobs) as publication_queue_empty,
      (select count(*)::integer=2 from supabase_migrations.schema_migrations where version=any($3::text[])) as both_migrations_applied`,
    [IDENTITY_RPC, CLAIM_RPC, MIGRATIONS.map((name) => name.slice(0, 14))]);
    const row = result.rows[0];
    const checks = ["identity_rpc","identity_worker_execute","identity_web_denied","identity_browser_denied",
      "publication_queue","publication_worker_execute","publication_web_denied","worker_table_denied",
      "publication_queue_empty","both_migrations_applied"];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + MIGRATIONS.length
      || row.latest_version !== MIGRATIONS.at(-1).slice(0, 14) || row.identity_owner !== "noitra_rpc_owner"
      || row.publication_claim_owner !== "noitra_rpc_owner" || checks.some((key) => row[key] !== true)) {
      fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
  } finally { if (connected) await post.end(); }

  const worker = new Client({ connectionString: workerUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-publication-worker-runtime-check" });
  connected = false;
  try {
    phase = "worker_rpc_runtime_check";
    await worker.connect(); connected = true;
    const identity = await worker.query(`select current_database() as db,current_user as role,
      has_function_privilege(current_user,$1,'EXECUTE') as can_read_identity,
      has_function_privilege(current_user,$2,'EXECUTE') as can_claim`, [IDENTITY_RPC, CLAIM_RPC]);
    if (identity.rows[0].db !== "postgres" || identity.rows[0].role !== "noitra_worker_login"
      || identity.rows[0].can_read_identity !== true || identity.rows[0].can_claim !== true) {
      fail("WORKER_RPC_IDENTITY_CHECK_FAILED");
    }
    const empty = await worker.query("select private.claim_evaluated_result_publication_job_v1(15) as job");
    if (empty.rows[0]?.job !== null) fail("PUBLICATION_EMPTY_QUEUE_RUNTIME_CHECK_FAILED");
    let invalidLeaseRejected = false;
    try {
      await worker.query(`select private.read_execution_node_artifact_identity_v1(
        gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),1)`);
    } catch (error) {
      invalidLeaseRejected = error?.code === "P0001" && error?.message === "EXECUTION_NODE_ARTIFACT_IDENTITY_LEASE_LOST";
    }
    if (!invalidLeaseRejected) fail("WORKER_ARTIFACT_IDENTITY_RUNTIME_CHECK_FAILED");
  } finally { if (connected) await worker.end(); }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, migrations: MIGRATIONS.map((name) => name.slice(0, 14)),
    strictTls: true, hostedRollbackQualification: "passed_and_rolled_back", migrationPush: "applied",
    hostedPostchecks: "passed", workerIdentity: "verified", publicationQueue: "empty", modelExecution: "unchanged" })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}(?::[0-9]+)?$/u.test(error.message)
    ? error.message : "HOSTED_EVALUATED_PUBLICATION_MIGRATION_FAILED";
  process.stderr.write(`${JSON.stringify({ phase, error: message })}\n`);
  process.exitCode = 1;
});
