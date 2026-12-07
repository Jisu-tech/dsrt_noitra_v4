import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const migrationName = "20261207000006_groq_api_reference_candidates.sql";
const migrationVersion = migrationName.slice(0, 14);
const priorVersion = "20261207000005";
const priorCount = 270;

function fail(code) { throw new Error(code); }
function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== projectRef || confirmation !== projectRef || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${projectRef}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && user === `postgres.${projectRef}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}
function bodyOf(sql) {
  const lines = sql.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const significant = lines.map((line, index) => ({ value: line.trim().toLowerCase(), index }))
    .filter(({ value }) => value !== "" && !value.startsWith("--"));
  if (significant[0]?.value !== "begin;" || significant.at(-1)?.value !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) fail("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  lines.splice(significant.at(-1).index, 1);
  lines.splice(significant[0].index, 1);
  return lines.join("\n");
}
function safeCode(error) {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && (/^\d{5}$/u.test(error.code) || ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET",
      "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(error.code))) return error.code;
  return "HOSTED_MIGRATION_DEPLOYMENT_FAILED";
}

const { urlText, caFile } = target();
const ca = await readFile(caFile, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const sql = bodyOf(await readFile(new URL(`../supabase/migrations/${migrationName}`, import.meta.url), "utf8"));
const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
  application_name: "noitra-groq-api-reference-candidates-migration" });
let connected = false;
let transactionOpen = false;

async function state() {
  const result = await client.query(`select current_database() as db,current_user as role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as migration_head,
    to_regclass('public.registry_groq_endpoint_facts_candidates') is not null as candidate_table`);
  return result.rows[0];
}
async function checkPostconditions() {
  const result = await client.query(`select
    (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_groq_endpoint_facts_candidates'::regclass) as rls,
    has_table_privilege('noitra_registry_operator','public.registry_groq_endpoint_facts_candidates','SELECT') as operator_read,
    not has_table_privilege('noitra_worker','public.registry_groq_endpoint_facts_candidates','SELECT') as worker_read_denied,
    not has_table_privilege('noitra_worker','public.registry_groq_endpoint_facts_candidates','INSERT') as worker_write_denied,
    not has_table_privilege('noitra_web','public.registry_groq_endpoint_facts_candidates','SELECT') as web_read_denied,
    not has_table_privilege('noitra_registry_scanner','public.registry_groq_endpoint_facts_candidates','SELECT') as scanner_read_denied,
    has_function_privilege('noitra_worker','private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_rpc,
    not has_function_privilege('noitra_web','private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as web_rpc_denied,
    (select pg_catalog.pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_catalog.pg_proc
      where oid='private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)'::regprocedure) as rpc_owner,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.registry_groq_endpoint_facts_candidates'::regclass
      and tgname='registry_groq_endpoint_facts_append_only' and not tgisinternal and tgenabled in ('O','A')) as append_only,
    position('candidate_only_no_route_authority' in pg_catalog.pg_get_functiondef(
      'private.valid_registry_groq_endpoint_facts_candidate_v1(jsonb)'::regprocedure))>0 as no_route_authority`);
  if (Object.values(result.rows[0] ?? {}).some((value) => value !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
}

try {
  await client.connect(); connected = true;
  const before = await state();
  const major = Number(String(before.server_version).split(".", 1)[0]);
  if (before.db !== "postgres" || before.role !== "postgres" || major !== 17
    || before.candidate_table !== false) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  if (Number(before.migration_count) === priorCount + 1 && before.migration_head === migrationVersion) {
    await checkPostconditions();
    process.stdout.write(`${JSON.stringify({ projectRef, migrationHead: `${priorCount + 1}/${migrationVersion}`,
      strictTls: true, state: "already_applied_and_verified", routeAuthorityGranted: false })}\n`);
  } else {
    if (Number(before.migration_count) !== priorCount || before.migration_head !== priorVersion) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    const executeMigration = async (tag) => {
      await client.query("begin"); transactionOpen = true;
      await client.query("set transaction isolation level serializable");
      await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='150s'");
      await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [tag]);
      await client.query(sql);
    };
    await executeMigration("noitra:hosted:groq-api-reference-candidates:preflight");
    await checkPostconditions();
    await client.query("rollback"); transactionOpen = false;
    const afterRollback = await state();
    if (Number(afterRollback.migration_count) !== priorCount || afterRollback.migration_head !== priorVersion
      || afterRollback.candidate_table !== false) fail("HOSTED_MIGRATION_ROLLBACK_MISMATCH");
    await executeMigration("noitra:hosted:groq-api-reference-candidates:apply");
    await client.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,null,$2)",
      [migrationVersion, "groq_api_reference_candidates"]);
    await client.query("commit"); transactionOpen = false;
    await checkPostconditions();
    const after = await state();
    if (Number(after.migration_count) !== priorCount + 1 || after.migration_head !== migrationVersion
      || after.candidate_table !== true) fail("HOSTED_MIGRATION_FINAL_HEAD_MISMATCH");
    process.stdout.write(`${JSON.stringify({ projectRef, serverVersion: after.server_version,
      migrationHead: `${after.migration_count}/${migrationVersion}`, strictTls: true,
      rollbackPreflight: "passed", state: "applied_and_verified", routeAuthorityGranted: false })}\n`);
  }
} catch (error) {
  if (transactionOpen) await client.query("rollback").catch(() => undefined);
  process.stderr.write(`${safeCode(error)}\n`);
  process.exitCode = 1;
} finally {
  if (connected) await client.end().catch(() => undefined);
}
