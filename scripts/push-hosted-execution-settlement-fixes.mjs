import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 219;
const BASELINE_VERSION = "20261130000014";
const TARGET_COUNT = 224;
const TARGET_VERSION = "20261130000019";
const MIGRATIONS = [
  "20261130000015_execution_attempt_data_class_lock_fix.sql",
  "20261130000016_execution_attempt_legacy_proof_check.sql",
  "20261130000017_execution_immutable_row_lock_privileges.sql",
  "20261130000018_execution_attempt_allocation_qualification.sql",
  "20261130000019_execution_attempt_replay_conservation.sql",
];
const SUPABASE_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function fail(code) { throw new Error(code); }
function target() {
  if (process.env.SUPABASE_PROJECT_REF !== PROJECT_REF
    || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== PROJECT_REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${PROJECT_REF}`) fail("HOSTED_DATABASE_TARGET_INVALID");
  return { connectionString, caFile };
}
function runCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_HOME, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
  });
  if (result.error || result.status !== 0) {
    const url = new URL(connectionString);
    const secret = decodeURIComponent(url.password);
    let detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
      .replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(connectionString, "[redacted]");
    if (secret) detail = detail.replaceAll(secret, "[redacted]");
    detail = detail.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u)
      .map((line) => line.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 180);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const found = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])].sort();
  if (JSON.stringify(found) !== JSON.stringify([...MIGRATIONS].sort())) fail("UNEXPECTED_PENDING_MIGRATION_SET");
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("HOSTED_DATABASE_CA_INVALID");
  const gatePath = resolve("packages/runtime-config/src/index.ts");
  const gateBefore = await readFile(gatePath, "utf8");
  if (!/export const MODEL_EXECUTION_RELEASED_V1 = false as const;/u.test(gateBefore)) fail("MODEL_EXECUTION_RELEASE_GATE_NOT_CLOSED");
  const gateDigest = createHash("sha256").update(gateBefore).digest("hex");
  await mkdir(SUPABASE_HOME, { recursive: true });
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, query_timeout: 25_000,
    application_name: "noitra-hosted-settlement-fixes-deployment" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    const before = (await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      not exists(select 1 from supabase_migrations.schema_migrations where version in
        ('20261130000015','20261130000016','20261130000017','20261130000018','20261130000019')) as targets_unapplied,
      exists(select 1 from pg_constraint where conrelid='private.execution_attempts'::regclass
        and conname='execution_attempts_check2') as stale_constraint_present,
      to_regprocedure('private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)') is not null as settlement_function_present`)).rows[0];
    if (!before || before.database_name !== "postgres" || before.database_role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.targets_unapplied !== true || before.stale_constraint_present !== true
      || before.settlement_function_present !== true) fail("HOSTED_PRE_PUSH_BASELINE_MISMATCH");

    const qualification = spawnSync(process.execPath, ["--env-file-if-exists=.env",
      "scripts/qualify-hosted-execution-settlement-fixes.mjs", PROJECT_REF], {
      cwd: process.cwd(), encoding: "utf8", timeout: 180_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
    });
    if (qualification.error || qualification.status !== 0) fail("ROLLBACK_QUALIFICATION_REQUIRED");
    runCli(["db", "push", "--dry-run"], connectionString);
    runCli(["db", "push"], connectionString);

    const after = (await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as target_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as target_version,
      not exists(select 1 from pg_constraint where conrelid='private.execution_attempts'::regclass
        and conname='execution_attempts_check2') as stale_constraint_removed,
      position('FOR SHARE' in upper(pg_get_functiondef('private.guard_execution_attempt_data_class_evidence_v1()'::regprocedure)))=0 as attempt_guard_no_row_lock,
      has_column_privilege('noitra_rpc_owner','public.route_hold_allocations','allocation_id','UPDATE') as allocation_lock_column_grant,
      has_column_privilege('noitra_rpc_owner','public.route_bound_nodes','node_id','UPDATE') as bound_node_lock_column_grant,
      position('select a.resource_unit from public.route_bound_node_allocations a' in lower(pg_get_functiondef(
        'private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)'::regprocedure)))>0 as qualified_resource_select,
      position('group by a.resource_unit having count(*) <> 1' in lower(pg_get_functiondef(
        'private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)'::regprocedure)))>0 as qualified_resource_group,
      position('v_free <> -v_actual' in lower(pg_get_functiondef(
        'private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)'::regprocedure)))>0 as replay_net_conservation`,
    [TARGET_COUNT, TARGET_VERSION])).rows[0];
    if (!after || Object.values(after).some((value) => value !== true)) fail("HOSTED_POST_PUSH_VERIFICATION_FAILED");
    const gateAfter = await readFile(gatePath, "utf8");
    if (createHash("sha256").update(gateAfter).digest("hex") !== gateDigest) fail("MODEL_EXECUTION_RELEASE_GATE_CHANGED");
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, strictTls: true, rollbackQualification: "passed",
      exactMigrationDryRun: "passed", migrationCount: TARGET_COUNT, latestMigration: TARGET_VERSION,
      modelExecutionReleaseGate: "closed" })}\n`);
  } finally {
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_SETTLEMENT_FIX_DEPLOYMENT_FAILED";
  process.stderr.write(`${/^[A-Za-z0-9_:/ .\-\[\]]{1,220}$/u.test(message) ? message : "HOSTED_SETTLEMENT_FIX_DEPLOYMENT_FAILED"}\n`);
  process.exitCode = 1;
});
