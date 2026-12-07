import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const migrationName = "20261206000006_groq_model_facts_candidates.sql";
const migrationVersion = migrationName.slice(0, 14);

function fail(code) { throw new Error(code); }
function connectionTarget() {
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
function transactionBody(sql) {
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

const { urlText, caFile } = connectionTarget();
const ca = await readFile(caFile, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const sql = transactionBody(await readFile(new URL(`../supabase/migrations/${migrationName}`, import.meta.url), "utf8"));
const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 10_000, application_name: "noitra-groq-model-facts-candidates-migration" });
let connected = false;
let transactionOpen = false;

async function state() {
  const result = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    to_regclass('public.registry_groq_model_facts_candidates') is not null as candidate_table`);
  return result.rows[0];
}
async function postconditions() {
  const result = await client.query(`select
    (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_groq_model_facts_candidates'::regclass) as rls,
    has_table_privilege('noitra_registry_operator','public.registry_groq_model_facts_candidates','SELECT') as operator_read,
    not has_table_privilege('noitra_worker','public.registry_groq_model_facts_candidates','SELECT') as worker_read_denied,
    not has_table_privilege('noitra_worker','public.registry_groq_model_facts_candidates','INSERT') as worker_write_denied,
    not has_table_privilege('noitra_web','public.registry_groq_model_facts_candidates','SELECT') as web_read_denied,
    has_function_privilege('noitra_worker','private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_rpc,
    not has_function_privilege('noitra_web','private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as web_rpc_denied,
    (select pg_catalog.pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_catalog.pg_proc
      where oid='private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)'::regprocedure) as rpc_owner,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.registry_groq_model_facts_candidates'::regclass
      and tgname='registry_groq_model_facts_candidates_append_only' and not tgisinternal and tgenabled in ('O','A')) as append_only,
    position('candidate_only_no_route_authority' in pg_catalog.pg_get_functiondef(
      'private.valid_registry_groq_model_facts_candidate_v1(jsonb)'::regprocedure))>0 as no_route_authority,
    position('REGISTRY_GROQ_FACT_EVIDENCE_UNBOUND' in pg_catalog.pg_get_functiondef(
      'private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)'::regprocedure))>0 as evidence_binding`);
  if (Object.values(result.rows[0] ?? {}).some((value) => value !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
}

try {
  await client.connect(); connected = true;
  const baseline = await state();
  if (baseline.db !== "postgres" || baseline.role !== "postgres"
    || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
    || Number(baseline.migration_count) !== 260 || baseline.latest_version !== "20261206000005"
    || baseline.candidate_table !== false) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

  await client.query("begin"); transactionOpen = true;
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='150s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:groq-model-facts-candidates:preflight',0))");
  await client.query(sql);
  await postconditions();
  await client.query("rollback"); transactionOpen = false;
  const afterRollback = await state();
  if (Number(afterRollback.migration_count) !== 260 || afterRollback.latest_version !== "20261206000005"
    || afterRollback.candidate_table !== false) fail("HOSTED_PREFLIGHT_ROLLBACK_MISMATCH");

  const beforeApply = await state();
  if (Number(beforeApply.migration_count) !== 260 || beforeApply.latest_version !== "20261206000005"
    || beforeApply.candidate_table !== false) fail("HOSTED_MIGRATION_SEQUENCE_MISMATCH");
  await client.query("begin"); transactionOpen = true;
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='150s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:groq-model-facts-candidates:apply',0))");
  await client.query(sql);
  await client.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,null,$2)",
    [migrationVersion, "groq_model_facts_candidates"]);
  await client.query("commit"); transactionOpen = false;
  await postconditions();
  const final = await state();
  if (Number(final.migration_count) !== 261 || final.latest_version !== migrationVersion || final.candidate_table !== true) {
    fail("HOSTED_MIGRATION_FINAL_HEAD_MISMATCH");
  }
  process.stdout.write(`${JSON.stringify({ projectRef, serverVersion: final.server_version,
    migrationHead: `${final.migration_count}/${final.latest_version}`, strictTls: true,
    rollbackPreflight: "passed", candidateOnly: true, routeAuthority: "not_granted", modelExecution: "unchanged" })}\n`);
} catch (error) {
  if (transactionOpen) await client.query("rollback").catch(() => undefined);
  process.stderr.write(`${safeCode(error)}\n`);
  process.exitCode = 1;
} finally {
  if (connected) await client.end().catch(() => undefined);
}
