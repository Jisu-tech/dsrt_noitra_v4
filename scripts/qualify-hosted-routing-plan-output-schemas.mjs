import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 181;
const BASELINE_VERSION = "20261127000018";
const VERSION = "20261128000001";
const RPC = "private.read_routing_plan_output_schemas_v1(uuid,uuid,uuid,bigint,uuid,text)";
const MIGRATION = `supabase/migrations/${VERSION}_routing_plan_output_schema_source.sql`;
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}

async function main() {
  const { urlText, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  if (!migration.trim()) fail("MIGRATION_FILE_EMPTY");

  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-routing-output-schema-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect";
    await client.connect(); connected = true;
    phase = "baseline_check";
    const baseline = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as rpc_absent,
      to_regclass('private.routing_jobs') is not null as routing_jobs_present,
      to_regclass('private.plan_candidates') is not null as plan_candidates_present,
      to_regclass('private.planning_schema_revisions') is not null as schema_revisions_present`, [RPC]);
    const before = baseline.rows[0];
    if (before?.db !== "postgres" || before.role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.rpc_absent !== true || before.routing_jobs_present !== true
      || before.plan_candidates_present !== true || before.schema_revisions_present !== true) fail("HOSTED_BASELINE_MISMATCH");

    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "migration_rollback_qualification";
    await client.query(migration);
    const result = await client.query(`select
      to_regprocedure($1) is not null as rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_exec,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
      not has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') as scanner_denied,
      not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not exists (select 1 from pg_catalog.pg_proc p,
        lateral pg_catalog.aclexplode(p.proacl) a
        where p.oid=to_regprocedure($1) and a.grantee=0 and a.privilege_type='EXECUTE') as public_denied,
      (select p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as empty_search_path`, [RPC]);
    if (Object.values(result.rows[0] ?? {}).some((value) => value !== true)) fail("MIGRATION_PRIVILEGE_CHECK_FAILED");

    phase = "owner_role_probe";
    await client.query("set local role noitra_rpc_owner");
    await client.query("savepoint invalid_request_probe");
    phase = "invalid_request_call";
    let probeResult = "no_exception";
    try {
      await client.query(`select private.read_routing_plan_output_schemas_v1(
        null::uuid,null::uuid,null::uuid,null::bigint,null::uuid,null::text)`);
    } catch (error) {
      const code = typeof error?.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : "UNKNOWN";
      const message = typeof error?.message === "string" && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
        ? error.message : "UNCLASSIFIED";
      probeResult = code === "P0001" && message === "INVALID_ROUTING_OUTPUT_SCHEMA_REQUEST"
        ? "expected" : `${code}_${message}`;
    }
    await client.query("rollback to savepoint invalid_request_probe");
    await client.query("reset role");
    if (probeResult !== "expected") fail(`INVALID_REQUEST_PROBE_${probeResult}`);

    phase = "rollback_check";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as rpc_absent`, [RPC]);
    if (Number(after.rows[0].migration_count) !== BASELINE_COUNT
      || after.rows[0].latest_version !== BASELINE_VERSION || after.rows[0].rpc_absent !== true) {
      fail("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: before.server_version,
      baselineMigrationCount: BASELINE_COUNT, migrationDdlQualified: true, invalidRequestProbe: true,
      workerOnlyExecutionGrant: true, transactionRolledBack: true, migrationCountUnchanged: true })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* close transaction before disconnect */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z_]{1,32}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "ROUTING_OUTPUT_SCHEMA_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
