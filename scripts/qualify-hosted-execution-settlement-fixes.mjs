import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 219;
const BASELINE_VERSION = "20261130000014";
const MIGRATIONS = [
  "20261130000015_execution_attempt_data_class_lock_fix.sql",
  "20261130000016_execution_attempt_legacy_proof_check.sql",
  "20261130000017_execution_immutable_row_lock_privileges.sql",
  "20261130000018_execution_attempt_allocation_qualification.sql",
  "20261130000019_execution_attempt_replay_conservation.sql",
];

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || confirmation !== PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${PROJECT_REF}`) {
    throw new Error("HOSTED_DATABASE_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function migrationBody(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error(`MIGRATION_TRANSACTION_BOUNDARY_INVALID:${name}`);
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("HOSTED_DATABASE_CA_INVALID");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, query_timeout: 30_000,
    application_name: "noitra-settlement-fixes-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect(); connected = true;
    const before = (await client.query(`select current_database() as database_name,
      current_user as database_role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure('private.guard_execution_attempt_data_class_evidence_v1()') is not null as guard_present,
      to_regprocedure('private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)') is not null as settlement_function_present,
      exists(select 1 from pg_constraint where conrelid='private.execution_attempts'::regclass
        and conname='execution_attempts_check2') as duplicate_constraint_present`)).rows[0];
    if (!before || before.database_name !== "postgres" || before.database_role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.guard_present !== true || before.settlement_function_present !== true
      || before.duplicate_constraint_present !== true) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");

    await client.query("begin"); transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='45s'; set local idle_in_transaction_session_timeout='60s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:settlement-fixes:15-19',0))");
    for (const name of MIGRATIONS) {
      const body = migrationBody(await readFile(resolve("supabase/migrations", name), "utf8"), name);
      await client.query(body);
      await client.query("reset role");
      process.stdout.write(`qualified-in-transaction ${name}\n`);
    }
    const after = (await client.query(`select
      not exists(select 1 from supabase_migrations.schema_migrations where version in
        ('20261130000015','20261130000016','20261130000017','20261130000018','20261130000019')) as ledger_unchanged,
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
        'private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)'::regprocedure)))>0 as replay_net_conservation,
      (select count(*)::integer from private.execution_attempt_resource_settlements)=0 as no_attempt_receipts,
      (select count(*)::integer from private.execution_lane_reservation_settlements)=0 as no_lane_receipts`)).rows[0];
    if (!after || Object.values(after).some((value) => value !== true)) throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    await client.query("rollback"); transactionOpen = false;
    const final = (await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as ledger_count_unchanged,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as ledger_head_unchanged,
      exists(select 1 from pg_constraint where conrelid='private.execution_attempts'::regclass
        and conname='execution_attempts_check2') as schema_unchanged`, [BASELINE_COUNT, BASELINE_VERSION])).rows[0];
    if (!final || Object.values(final).some((value) => value !== true)) throw new Error("HOSTED_ROLLBACK_VERIFICATION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, strictTls: true,
      appliedMigrations: MIGRATIONS.length, qualification: "passed-inside-rollback-only-transaction",
      hostedLedgerUnchanged: true, providerRequests: 0 })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  const safe = /^[A-Z0-9_:-]{1,180}$/u.test(message) ? message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${safe}\n`);
  process.exitCode = 1;
});
