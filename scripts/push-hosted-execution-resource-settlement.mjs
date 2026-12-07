import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261130000009";
const BASELINE_COUNT = 214;
const TARGET_VERSION = "20261130000012";
const TARGET_COUNT = 217;
const EXPECTED = [
  "20261130000010_execution_attempt_resource_settlement.sql",
  "20261130000011_execution_lane_reservation_settlement.sql",
  "20261130000012_raw_byok_parent_settlement_publication_gate.sql",
];
const SUPABASE_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== PROJECT_REF
    || process.env.NOITRA_HOSTED_PROJECT_REF !== PROJECT_REF) fail("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    || url.pathname !== "/postgres" || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || url.port !== "5432" || username !== `postgres.${PROJECT_REF}`) fail("HOSTED_DATABASE_TARGET_INVALID");
  return { connectionString, caFile };
}

function check(row, code) {
  if (!row || Object.values(row).some((value) => value !== true)) fail(code);
}

function cli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run")
    ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])].sort();
  if (JSON.stringify(found) !== JSON.stringify([...EXPECTED].sort())) fail("UNEXPECTED_PENDING_MIGRATION_SET");
  return output;
}

async function main() {
  const { connectionString, caFile } = target();
  const gatePath = resolve("packages/runtime-config/src/index.ts");
  const gateSourceBefore = await readFile(gatePath, "utf8");
  if (!/export const MODEL_EXECUTION_RELEASED_V1 = false as const;/u.test(gateSourceBefore)) {
    fail("MODEL_EXECUTION_RELEASE_GATE_NOT_CLOSED");
  }
  const gateDigestBefore = createHash("sha256").update(gateSourceBefore).digest("hex");
  const qualification = spawnSync(process.execPath,
    ["--env-file-if-exists=.env", "--env-file-if-exists=.env.worker",
      "scripts/qualify-hosted-execution-resource-settlement.mjs", PROJECT_REF], {
      cwd: process.cwd(), encoding: "utf8", timeout: 180_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
    });
  if (qualification.error || qualification.status !== 0) fail("ROLLBACK_QUALIFICATION_REQUIRED");

  const ca = await import("node:fs/promises").then(({ readFile }) => readFile(caFile, "utf8"));
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("HOSTED_DATABASE_CA_INVALID");
  const beforeClient = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-execution-resource-settlement-pre-push" });
  try {
    await beforeClient.connect();
    const before = (await beforeClient.query(`select current_user='postgres' as admin_role,
      current_setting('server_version') like '17.%' as postgres_17,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as baseline_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as baseline_version,
      to_regclass('private.execution_attempt_resource_settlements') is null as attempt_table_absent,
      to_regclass('private.execution_lane_reservation_settlements') is null as parent_table_absent,
      to_regprocedure('private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)') is null as attempt_rpc_absent,
      to_regprocedure('private.settle_execution_lane_reservations_v1(uuid,uuid,uuid)') is null as parent_rpc_absent,
      not exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.run_lanes'::regclass
        and t.tgname='settle_byok_parent_hold_before_success' and not t.tgisinternal) as trigger_absent`,
    [BASELINE_COUNT, BASELINE_VERSION])).rows[0];
    check(before, "HOSTED_PRE_PUSH_BASELINE_MISMATCH");
  } finally { await beforeClient.end(); }

  cli(["db", "push", "--dry-run"], connectionString);
  cli(["db", "push"], connectionString);

  const afterClient = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-execution-resource-settlement-post-push" });
  try {
    await afterClient.connect();
    const after = (await afterClient.query(`select current_user='postgres' as admin_role,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as target_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as target_version,
      to_regclass('private.execution_attempt_resource_settlements') is not null as attempt_table_present,
      to_regclass('private.execution_lane_reservation_settlements') is not null as parent_table_present,
      attempt.oid is not null as attempt_rpc_present,
      pg_catalog.pg_get_userbyid(attempt.proowner)='noitra_rpc_owner' as attempt_rpc_owner,
      pg_catalog.has_function_privilege('noitra_worker',attempt.oid,'EXECUTE') as worker_attempt_rpc,
      not pg_catalog.has_function_privilege('noitra_web',attempt.oid,'EXECUTE') as web_denied_attempt_rpc,
      parent.oid is not null as parent_rpc_present,
      pg_catalog.pg_get_userbyid(parent.proowner)='noitra_rpc_owner' as parent_rpc_owner,
      pg_catalog.has_function_privilege('noitra_worker',parent.oid,'EXECUTE') as worker_parent_rpc,
      not pg_catalog.has_function_privilege('noitra_web',parent.oid,'EXECUTE') as web_denied_parent_rpc,
      exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.run_lanes'::regclass
        and t.tgname='settle_byok_parent_hold_before_success' and not t.tgisinternal) as success_trigger,
      pg_catalog.pg_get_userbyid(publisher.proowner)='noitra_rpc_owner' as publisher_owner,
      not pg_catalog.has_function_privilege('noitra_web',publisher.oid,'EXECUTE') as publisher_web_denied,
      exists (select 1 from pg_catalog.pg_proc trigger_proc where trigger_proc.oid=
        pg_catalog.to_regprocedure('private.settle_byok_parent_hold_before_success_v1()')
        and position('settle_execution_lane_reservations_v1' in pg_catalog.pg_get_functiondef(trigger_proc.oid))>0)
        as trigger_calls_parent
      from pg_catalog.pg_proc attempt,pg_catalog.pg_proc parent,pg_catalog.pg_proc publisher
      where attempt.oid=pg_catalog.to_regprocedure('private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)')
        and parent.oid=pg_catalog.to_regprocedure('private.settle_execution_lane_reservations_v1(uuid,uuid,uuid)')
        and publisher.oid=pg_catalog.to_regprocedure('private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)')`,
    [TARGET_COUNT, TARGET_VERSION])).rows[0];
    check(after, "HOSTED_POST_PUSH_VERIFICATION_FAILED");
  } finally { await afterClient.end(); }

  const gateSourceAfter = await readFile(gatePath, "utf8");
  if (createHash("sha256").update(gateSourceAfter).digest("hex") !== gateDigestBefore) {
    fail("MODEL_EXECUTION_RELEASE_GATE_CHANGED");
  }

  process.stdout.write(JSON.stringify({ projectRef: PROJECT_REF, migrations: EXPECTED,
    migrationCount: TARGET_COUNT, strictTls: true, rollbackQualification: "passed",
    exactDryRun: "passed", applied: true, modelExecutionReleaseGateChanged: false }) + "\n");
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message)
    ? error.message : "HOSTED_SETTLEMENT_MIGRATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
