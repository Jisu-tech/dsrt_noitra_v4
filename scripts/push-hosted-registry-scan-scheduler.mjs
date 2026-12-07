import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const VERSION = "20261207000003";
const NAME = "due_registry_scan_scheduler";
const MIGRATION = `${VERSION}_${NAME}.sql`;
const RPC = "private.enqueue_due_registry_sync_jobs_v1()";

function fail(code) { throw new Error(code); }
function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = process.env.SUPABASE_DB_ADMIN_URL;
  const workerUrl = process.env.WORKER_DATABASE_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || confirmation !== PROJECT_REF || !databaseUrl || !workerUrl || !caFile) {
    fail("HOSTED_TARGET_CONFIRMATION_REQUIRED");
  }
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if (!(parsed.protocol === "postgres:" || parsed.protocol === "postgresql:") || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${PROJECT_REF}.supabase.co`
      || parsed.hostname.endsWith(".pooler.supabase.com")
        && username === `postgres.${PROJECT_REF}` && parsed.port === "5432")) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  const workerParsed = new URL(workerUrl);
  const workerUsername = decodeURIComponent(workerParsed.username).toLowerCase();
  if (!(workerParsed.protocol === "postgres:" || workerParsed.protocol === "postgresql:")
    || workerParsed.pathname !== "/postgres"
    || !(workerParsed.hostname === `db.${PROJECT_REF}.supabase.co`
      || workerParsed.hostname.endsWith(".pooler.supabase.com")
        && workerUsername === `noitra_worker_login.${PROJECT_REF}` && workerParsed.port === "5432")) {
    fail("WORKER_DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { databaseUrl, workerUrl, caFile };
}
function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    fail("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}
function validateReceipt(value) {
  if (!value || value.schemaVersion !== 1 || typeof value.slotAtUtc !== "string"
    || !Number.isInteger(value.approvedScopeCount) || value.approvedScopeCount < 0 || value.approvedScopeCount > 256
    || !Number.isInteger(value.enqueuedCount) || value.enqueuedCount < 0 || value.enqueuedCount > value.approvedScopeCount) {
    fail("REGISTRY_SCHEDULER_RECEIPT_INVALID");
  }
  const slot = new Date(value.slotAtUtc);
  if (!Number.isFinite(slot.valueOf()) || slot.getUTCMinutes() !== 0 || slot.getUTCHours() % 6 !== 0) {
    fail("REGISTRY_SCHEDULER_SLOT_INVALID");
  }
  return { slotAtUtc: slot.toISOString(), approvedScopeCount: value.approvedScopeCount, enqueuedCount: value.enqueuedCount };
}

const { databaseUrl, workerUrl, caFile } = target();
const ca = await readFile(caFile, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const sql = migrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8"));
const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 10_000, application_name: "noitra-registry-scan-scheduler-migration" });
let connected = false;
let workerClient;
let workerConnected = false;
let transactionOpen = false;
let stage = "target_validation";

async function verifyWorkerAndSchedule({ schedule }) {
  stage = "worker_database_connect";
  workerClient = new Client({ connectionString: workerUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-scan-scheduler-worker-check" });
  await workerClient.connect(); workerConnected = true;
  const identity = await workerClient.query("select current_database() as database_name,current_user as database_role");
  if (identity.rows[0]?.database_name !== "postgres" || identity.rows[0]?.database_role !== "noitra_worker_login") {
    fail("WORKER_DATABASE_IDENTITY_MISMATCH");
  }
  stage = "worker_scheduler_execute_check";
  await workerClient.query("begin");
  const checked = await workerClient.query(`select private.enqueue_due_registry_sync_jobs_v1() as receipt`);
  const receipt = validateReceipt(checked.rows[0]?.receipt);
  await workerClient.query("rollback");
  if (!schedule) return receipt;
  stage = "current_slot_enqueue";
  const scheduled = await workerClient.query(`select private.enqueue_due_registry_sync_jobs_v1() as receipt`);
  return validateReceipt(scheduled.rows[0]?.receipt);
}

async function state() {
  const result = await client.query(`select current_database() as database_name,current_user as database_role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    exists(select 1 from supabase_migrations.schema_migrations where version=$1) as applied,
    to_regprocedure($2) is not null as function_present`, [VERSION, RPC]);
  return result.rows[0];
}
async function rollbackQualify() {
  stage = "rollback_qualification_begin";
  await client.query("begin"); transactionOpen = true;
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='90s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-scan-scheduler:qualify',0))");
  stage = "rollback_qualification_migration";
  await client.query(sql);
  // The disposable migration transaction is run by postgres for ownership and
  // ledger checks. Grant only inside this transaction so rollback removes it;
  // committed access is exercised later through the actual worker login.
  stage = "rollback_qualification_temporary_grant";
  await client.query(`grant execute on function ${RPC} to postgres`);
  stage = "rollback_qualification_reset_role";
  await client.query("reset role");
  stage = "rollback_qualification_grants";
  const grants = await client.query(`select
    pg_catalog.pg_get_userbyid(proc.proowner)='noitra_rpc_owner' as owner_ok,
    proc.prosecdef as security_definer,
    has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_allowed,
    has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') as scanner_allowed,
    not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
    not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied
    from pg_catalog.pg_proc proc where proc.oid=$1::regprocedure`, [RPC]);
  if (!grants.rows[0] || Object.values(grants.rows[0]).some((value) => value !== true)) {
    fail("REGISTRY_SCHEDULER_PRIVILEGE_QUALIFICATION_FAILED");
  }

  stage = "rollback_qualification_scheduler_call";
  const invocation = await client.query(`select private.enqueue_due_registry_sync_jobs_v1() as receipt`);
  const receipt = validateReceipt(invocation.rows[0]?.receipt);
  stage = "rollback_qualification_scope_coverage";
  const coverage = await client.query(`select count(*)::integer as covered_count from (
    select distinct manifest.provider_id,manifest.coverage_scope_digest
      from public.registry_source_manifests manifest
      join public.registry_sync_jobs job on job.provider_id=manifest.provider_id
        and job.source_scope_digest=manifest.coverage_scope_digest and job.slot_at=$1::timestamptz
     where manifest.approval_state='approved' and manifest.credential_role is null
  ) covered`, [receipt.slotAtUtc]);
  if (Number(coverage.rows[0]?.covered_count) !== receipt.approvedScopeCount) {
    fail("REGISTRY_SCHEDULER_SCOPE_COVERAGE_FAILED");
  }
  stage = "rollback_qualification_rollback";
  await client.query("rollback"); transactionOpen = false;
  stage = "rollback_qualification_postcheck";
  const afterRollback = await state();
  if (Number(afterRollback.migration_count) !== 267 || afterRollback.latest_version !== "20261207000002"
    || afterRollback.applied) fail("REGISTRY_SCHEDULER_ROLLBACK_STATE_CHANGED");
  return { ...receipt, everyApprovedPublicScopeCovered: true, disposablePostgresGrantRolledBack: true, rolledBack: true };
}

try {
  stage = "database_connect";
  await client.connect(); connected = true;
  stage = "hosted_baseline_check";
  let baseline = await state();
  if (baseline.database_name !== "postgres" || baseline.database_role !== "postgres"
    || Number(String(baseline.server_version).split(".", 1)[0]) !== 17) fail("HOSTED_POSTGRES_17_REQUIRED");
  if (baseline.applied === true) {
    if (baseline.function_present !== true) fail("APPLIED_SCHEDULER_FUNCTION_MISSING");
    const currentSlot = await verifyWorkerAndSchedule({ schedule: true });
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, migrationApplied: true,
      migrationCount: Number(baseline.migration_count), latestVersion: baseline.latest_version,
      workerIdentityVerified: true, currentSlot })}\n`);
    process.exitCode = 0;
  } else {
    if (Number(baseline.migration_count) !== 267 || baseline.latest_version !== "20261207000002"
      || baseline.function_present !== false) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    const qualification = await rollbackQualify();

    stage = "hosted_migration_apply";
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='90s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-scan-scheduler:apply',0))");
    await client.query(sql);
    await client.query("reset role");
    await client.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,null,$2)", [VERSION, NAME]);
    const postcondition = await client.query(`select
      pg_catalog.pg_get_userbyid(proc.proowner)='noitra_rpc_owner' as owner_ok,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_allowed,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied
      from pg_catalog.pg_proc proc where proc.oid=$1::regprocedure`, [RPC]);
    if (!postcondition.rows[0] || Object.values(postcondition.rows[0]).some((value) => value !== true)) {
      fail("REGISTRY_SCHEDULER_POSTCONDITION_FAILED");
    }
    baseline = await state();
    if (Number(baseline.migration_count) !== 268 || baseline.latest_version !== VERSION || !baseline.applied) {
      fail("HOSTED_MIGRATION_HEAD_MISMATCH");
    }
    stage = "hosted_migration_commit";
    await client.query("commit"); transactionOpen = false;

    // Verify permissions through the actual worker login, then enqueue the
    // current slot in autocommit so the enabled worker can process it.
    const receipt = await verifyWorkerAndSchedule({ schedule: true });
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, migrationApplied: true,
      migrationCount: 268, latestVersion: VERSION, rollbackQualification: qualification,
      currentSlot: receipt, routeAuthorityGranted: false, modelExecutionReleaseChanged: false, strictTls: true })}\n`);
  }
} catch (error) {
  if (transactionOpen) await client.query("rollback").catch(() => undefined);
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : typeof error === "object" && error && "code" in error && /^[0-9A-Z]{5}$/u.test(error.code)
      ? error.code : "HOSTED_REGISTRY_SCAN_SCHEDULER_DEPLOYMENT_FAILED";
  const detail = error instanceof Error ? error.message.replace(/[\r\n]+/gu, " ").slice(0, 240) : "";
  process.stderr.write(`${code} stage=${stage}${detail ? ` detail=${detail}` : ""}\n`);
  process.exitCode = 1;
} finally {
  if (workerConnected) await workerClient.end().catch(() => undefined);
  if (connected) await client.end().catch(() => undefined);
}
