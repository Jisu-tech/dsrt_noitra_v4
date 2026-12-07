import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";

function configuredTarget() {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (projectRef !== PROJECT_REF || confirmation !== PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${PROJECT_REF}`) {
    throw new Error("HOSTED_DATABASE_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

async function main() {
  const { connectionString, caFile } = configuredTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("HOSTED_DATABASE_CA_INVALID");
  const runtimeConfig = await readFile("packages/runtime-config/src/index.ts", "utf8");
  if (!/MODEL_EXECUTION_RELEASED_V1\s*=\s*false\s+as\s+const/u.test(runtimeConfig)) {
    throw new Error("MODEL_EXECUTION_RELEASE_GATE_CHANGED");
  }
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-hosted-execution-settlement-audit" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    const result = await client.query(`
      select current_database() as database_name, current_user as database_role,
        current_setting('server_version') as server_version,
        (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
        (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
        exists(select 1 from supabase_migrations.schema_migrations where version='20261130000012') as settlement_migration_present,
        pg_catalog.to_regclass('private.execution_attempt_resource_settlements') is not null as attempt_receipt_table,
        pg_catalog.to_regclass('private.execution_lane_reservation_settlements') is not null as parent_receipt_table,
        attempt.proowner = (select oid from pg_catalog.pg_roles where rolname='noitra_rpc_owner') as attempt_rpc_owner,
        parent.proowner = (select oid from pg_catalog.pg_roles where rolname='noitra_rpc_owner') as parent_rpc_owner,
        pg_catalog.has_function_privilege('noitra_worker',attempt.oid,'EXECUTE') as worker_attempt_rpc,
        pg_catalog.has_function_privilege('noitra_worker',parent.oid,'EXECUTE') as worker_parent_rpc,
        not pg_catalog.has_function_privilege('noitra_web',attempt.oid,'EXECUTE') as web_denied_attempt_rpc,
        not pg_catalog.has_function_privilege('noitra_web',parent.oid,'EXECUTE') as web_denied_parent_rpc,
        not pg_catalog.has_function_privilege('anon',attempt.oid,'EXECUTE') as anon_denied_attempt_rpc,
        not pg_catalog.has_function_privilege('authenticated',parent.oid,'EXECUTE') as auth_denied_parent_rpc,
        attempt_table.relrowsecurity as attempt_table_rls,
        parent_table.relrowsecurity as parent_table_rls,
        pg_catalog.pg_get_userbyid(attempt_table.relowner)='noitra_rpc_owner' as attempt_table_owner,
        pg_catalog.pg_get_userbyid(parent_table.relowner)='noitra_rpc_owner' as parent_table_owner,
        not pg_catalog.has_table_privilege('noitra_web',attempt_table.oid,'SELECT') as web_denied_attempt_table,
        not pg_catalog.has_table_privilege('noitra_worker',attempt_table.oid,'SELECT') as worker_denied_attempt_table,
        not pg_catalog.has_table_privilege('noitra_web',parent_table.oid,'SELECT') as web_denied_parent_table,
        not pg_catalog.has_table_privilege('noitra_worker',parent_table.oid,'SELECT') as worker_denied_parent_table,
        exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid=attempt_table.oid
          and t.tgname='execution_attempt_resource_settlements_append_only' and not t.tgisinternal) as attempt_append_only_trigger,
        exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid=parent_table.oid
          and t.tgname='execution_lane_reservation_settlements_append_only' and not t.tgisinternal) as parent_append_only_trigger,
        exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.run_lanes'::regclass
          and t.tgname='settle_byok_parent_hold_before_success' and not t.tgisinternal) as parent_success_trigger,
        trigger_fn.proowner = (select oid from pg_catalog.pg_roles where rolname='noitra_rpc_owner') as trigger_owner,
        position('settle_execution_lane_reservations_v1' in pg_catalog.pg_get_functiondef(trigger_fn.oid)) > 0 as trigger_calls_parent_rpc,
        position('execution_lane_reservation_settlements' in pg_catalog.pg_get_functiondef(publisher.oid)) > 0 as publisher_checks_parent_receipt,
        position('execution_attempt_resource_settlements' in pg_catalog.pg_get_functiondef(publisher.oid)) > 0 as publisher_checks_attempt_receipt,
        publisher.proowner = (select oid from pg_catalog.pg_roles where rolname='noitra_rpc_owner') as publisher_owner,
        not pg_catalog.has_function_privilege('noitra_web',publisher.oid,'EXECUTE') as web_denied_publisher,
        position('retained_unknown' in pg_catalog.pg_get_constraintdef(movement.oid,true)) > 0 as unknown_bucket_preserved,
        (select count(*)::integer from private.execution_attempt_resource_settlements) as attempt_receipt_count,
        (select count(*)::integer from private.execution_lane_reservation_settlements) as parent_receipt_count,
        (select count(*)::integer from private.execution_attempts where settlement_state='pending') as pending_attempt_settlement_count,
        (select count(*)::integer from public.reservations where state='held') as held_reservation_count
      from pg_catalog.pg_proc attempt, pg_catalog.pg_proc parent, pg_catalog.pg_proc trigger_fn,
        pg_catalog.pg_proc publisher, pg_catalog.pg_class attempt_table, pg_catalog.pg_class parent_table,
        pg_catalog.pg_constraint movement
      where attempt.oid=pg_catalog.to_regprocedure('private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)')
        and parent.oid=pg_catalog.to_regprocedure('private.settle_execution_lane_reservations_v1(uuid,uuid,uuid)')
        and trigger_fn.oid=pg_catalog.to_regprocedure('private.settle_byok_parent_hold_before_success_v1()')
        and publisher.oid=pg_catalog.to_regprocedure('private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)')
        and attempt_table.oid='private.execution_attempt_resource_settlements'::regclass
        and parent_table.oid='private.execution_lane_reservation_settlements'::regclass
        and movement.conrelid='public.route_allocation_movements'::regclass
        and movement.conname='route_allocation_movements_check1'
    `);
    const row = result.rows[0];
    if (!row || row.database_name !== "postgres" || row.database_role !== "postgres"
      || Number(row.server_version.split(".", 1)[0]) !== 17
      || Number(row.migration_count) < 217 || row.latest_migration < "20261130000012"
      || row.settlement_migration_present !== true) {
      throw new Error("HOSTED_SETTLEMENT_SCHEMA_BASELINE_MISMATCH");
    }
    const required = ["attempt_receipt_table", "parent_receipt_table", "attempt_rpc_owner", "parent_rpc_owner",
      "worker_attempt_rpc", "worker_parent_rpc", "web_denied_attempt_rpc", "web_denied_parent_rpc",
      "anon_denied_attempt_rpc", "auth_denied_parent_rpc", "attempt_table_rls", "parent_table_rls",
      "attempt_table_owner", "parent_table_owner", "web_denied_attempt_table", "worker_denied_attempt_table",
      "web_denied_parent_table", "worker_denied_parent_table", "attempt_append_only_trigger", "parent_append_only_trigger",
      "parent_success_trigger", "trigger_owner", "trigger_calls_parent_rpc", "publisher_checks_parent_receipt",
      "publisher_checks_attempt_receipt", "publisher_owner", "web_denied_publisher", "unknown_bucket_preserved"];
    if (required.some((key) => row[key] !== true)) throw new Error("HOSTED_SETTLEMENT_BOUNDARY_AUDIT_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, strictTls: true, readOnly: true,
      executionReleaseGate: false, behavioralQualification: false,
      schema: { migrationCount: Number(row.migration_count), latestMigration: row.latest_migration,
        postgresMajor: 17 }, privilegeAndPublicationChecks: "passed",
      operationalCounts: { attemptReceipts: Number(row.attempt_receipt_count), parentReceipts: Number(row.parent_receipt_count),
        pendingAttemptSettlements: Number(row.pending_attempt_settlement_count), heldReservations: Number(row.held_reservation_count) } })}\n`);
  } finally {
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_SETTLEMENT_AUDIT_FAILED";
  const code = /^[A-Z][A-Z0-9_]{0,100}$/u.test(message) ? message
    : typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^[A-Z0-9_]{5,32}$/u.test(error.code)
      ? `HOSTED_SETTLEMENT_AUDIT_SQL_${error.code}` : "HOSTED_SETTLEMENT_AUDIT_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
