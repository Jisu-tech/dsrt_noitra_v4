import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const migrations = [
  { version: "20261206000003", name: "snapshot_independent_route_membership", file: "20261206000003_snapshot_independent_route_membership.sql" },
  { version: "20261206000004", name: "registry_partition_candidate_import", file: "20261206000004_registry_partition_candidate_import.sql" },
  { version: "20261206000005", name: "registry_candidate_import_row_lock_privileges", file: "20261206000005_registry_candidate_import_row_lock_privileges.sql" },
];

function fail(code) { throw new Error(code); }
function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== projectRef || confirmation !== projectRef || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${projectRef}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${projectRef}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}
function body(sql) {
  const lines = sql.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ text: line.trim().toLowerCase(), index }))
    .filter(({ text }) => text !== "" && !text.startsWith("--"));
  if (meaningful[0]?.text !== "begin;" || meaningful.at(-1)?.text !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) fail("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}
function safeCode(error) {
  if (typeof error?.code === "string" && /^[0-9A-Z_]{1,32}$/u.test(error.code)) return error.code;
  return "HOSTED_MIGRATION_DEPLOYMENT_FAILED";
}

const { urlText, caFile } = target();
const ca = await readFile(caFile, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const prepared = await Promise.all(migrations.map(async (item) => ({ ...item,
  sql: body(await readFile(new URL(`../supabase/migrations/${item.file}`, import.meta.url), "utf8")) })));
const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 10_000, application_name: "noitra-registry-partition-candidate-migrations" });
let connected = false;
let transactionOpen = false;
let currentVersion = null;
const applied = [];

async function state() {
  const result = await client.query(`select current_database() as db,current_user as role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
  return result.rows[0];
}
async function requiredPostconditions() {
  const result = await client.query(`select
    not (select attnotnull from pg_catalog.pg_attribute where attrelid='public.deployment_revisions'::regclass
      and attname='catalog_snapshot_id' and not attisdropped) as snapshot_link_optional,
    to_regclass('private.registry_provider_partition_candidate_imports') is not null as import_audit_table,
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p
      where p.oid=to_regprocedure('private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)')) as import_rpc_owner,
    has_function_privilege('noitra_registry_operator','private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)','EXECUTE') as operator_exec,
    not has_function_privilege('noitra_web','private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)','EXECUTE') as web_denied,
    not has_function_privilege('noitra_worker','private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)','EXECUTE') as worker_denied,
    not has_function_privilege('noitra_registry_scanner','private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)','EXECUTE') as scanner_denied,
    not has_function_privilege('noitra_registry_publisher','private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)','EXECUTE') as publisher_denied,
    (to_regclass('private.registry_provider_partition_candidate_imports') is null or
      exists(select 1 from pg_catalog.pg_trigger where tgrelid='private.registry_provider_partition_candidate_imports'::regclass
        and tgname='registry_provider_partition_candidate_imports_append_only' and not tgisinternal)) as audit_append_only,
    (to_regprocedure('private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)') is not null
      and position('OWNER_ROUTE_REVIEW_REQUIRED' in pg_catalog.pg_get_functiondef(
        'private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)'::regprocedure))>0) as route_review_gate,
    (to_regprocedure('private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)') is not null
      and position('candidate_only_no_route_authority' in pg_catalog.pg_get_functiondef(
        'private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)'::regprocedure))>0) as non_authorizing_receipt,
    has_column_privilege('noitra_rpc_owner','public.registry_scan_completions','scan_fence','UPDATE') as scan_row_lock,
    has_column_privilege('noitra_rpc_owner','public.registry_model_identity_reviews','source_scope_digest','UPDATE') as review_row_lock,
    has_column_privilege('noitra_rpc_owner','private.registry_provider_partition_candidate_imports','bundle_digest','UPDATE') as audit_row_lock,
    not has_table_privilege('noitra_rpc_owner','public.registry_scan_completions','UPDATE') as no_scan_table_update,
    not has_table_privilege('noitra_rpc_owner','public.registry_model_identity_reviews','UPDATE') as no_review_table_update,
    not has_table_privilege('noitra_rpc_owner','private.registry_provider_partition_candidate_imports','UPDATE') as no_audit_table_update`);
  if (Object.values(result.rows[0] ?? {}).some((value) => value !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
}

try {
  await client.connect(); connected = true;
  const baseline = await state();
  if (baseline.db !== "postgres" || baseline.role !== "postgres" || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
    || Number(baseline.migration_count) !== 257 || baseline.latest_version !== "20261206000002") fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  currentVersion = baseline.latest_version;
  let currentCount = Number(baseline.migration_count);
  const functionsBefore = await client.query(`select string_agg(p.proname||'|'||pg_catalog.pg_get_userbyid(p.proowner)||'|'||coalesce(p.proacl::text,''),E'\n' order by p.proname) as value
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='private'
      and p.proname in ('read_work_quote_route_authority','read_execution_provider_endpoint_source',
        'publish_evaluated_lane_result','read_work_byok_baseline_route_source_v1','issue_byok_credential_entitlement_v1','issue_managed_pool_grant')`);

  await client.query("begin"); transactionOpen = true;
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='150s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-partition-candidate-import:preflight',0))");
  for (const migration of prepared) await client.query(migration.sql);
  await requiredPostconditions();
  const functionsAfterPreflight = await client.query(`select string_agg(p.proname||'|'||pg_catalog.pg_get_userbyid(p.proowner)||'|'||coalesce(p.proacl::text,''),E'\n' order by p.proname) as value
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='private'
      and p.proname in ('read_work_quote_route_authority','read_execution_provider_endpoint_source',
        'publish_evaluated_lane_result','read_work_byok_baseline_route_source_v1','issue_byok_credential_entitlement_v1','issue_managed_pool_grant')`);
  if (functionsBefore.rows[0]?.value !== functionsAfterPreflight.rows[0]?.value) fail("HOSTED_FUNCTION_ACL_CHANGED_IN_PREFLIGHT");
  await client.query("rollback"); transactionOpen = false;
  const afterRollback = await state();
  if (Number(afterRollback.migration_count) !== 257 || afterRollback.latest_version !== currentVersion) fail("HOSTED_PREFLIGHT_ROLLBACK_MISMATCH");

  for (const migration of prepared) {
    const before = await state();
    const expectedVersion = String(Number(currentVersion) + 1).padStart(14, "0");
    if (migration.version !== expectedVersion || before.latest_version !== currentVersion
      || Number(before.migration_count) !== currentCount) fail("HOSTED_MIGRATION_SEQUENCE_MISMATCH");
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='150s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-partition-candidate-import:apply',0))");
    await client.query(migration.sql);
    await client.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,null,$2)",
      [migration.version, migration.name]);
    await client.query("commit"); transactionOpen = false;
    currentVersion = migration.version;
    currentCount += 1;
    applied.push(currentVersion);
  }
  await requiredPostconditions();
  const final = await state();
  if (Number(final.migration_count) !== currentCount || final.latest_version !== "20261206000005" || currentCount !== 260) fail("HOSTED_MIGRATION_FINAL_HEAD_MISMATCH");
  process.stdout.write(`${JSON.stringify({ projectRef, serverVersion: final.server_version,
    rollbackPreflight: "passed", applied, migrationHead: "260/20261206000005",
    routeAuthority: "not_granted_by_migrations", modelExecution: "release_flag_unchanged", strictTls: true })}\n`);
} catch (error) {
  if (transactionOpen) await client.query("rollback").catch(() => undefined);
  process.stderr.write(`${safeCode(error)}${currentVersion ? `:${currentVersion}` : ""}\n`);
  process.exitCode = 1;
} finally {
  if (connected) await client.end().catch(() => undefined);
}
