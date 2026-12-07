import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const version = "20261207000009";
const name = "demo_model_options_and_partial_usage";
const listSignature = "private.list_demo_model_options_v1(uuid,uuid,uuid)";
const failSignature = "private.fail_demo_model_execution_v2(uuid,uuid,uuid,text,text,jsonb,jsonb)";
function fail(code) { throw new Error(code); }
function safeCode(error) {
  if (error && typeof error.code === "string" && /^[0-9A-Z_]{1,32}$/u.test(error.code)) return error.code;
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  return "DEMO_OPTIONS_MIGRATION_FAILED";
}
function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== projectRef || process.argv[2] !== projectRef || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${projectRef}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${projectRef}` && url.port === "5432"))) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}
function migrationBody(sql) {
  const lines = sql.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line,index)=>({ text: line.trim().toLowerCase(),index })).filter(({text})=>text!==""&&!text.startsWith("--"));
  if (meaningful[0]?.text!=="begin;"||meaningful.at(-1)?.text!=="commit;") fail("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  lines.splice(meaningful.at(-1).index,1); lines.splice(meaningful[0].index,1); return lines.join("\n");
}

const { urlText, caFile } = target();
const ca = await readFile(caFile,"utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const sql = migrationBody(await readFile(new URL(`../supabase/migrations/${version}_${name}.sql`,import.meta.url),"utf8"));
const client=new Client({connectionString:urlText,ssl:{ca,rejectUnauthorized:true},connectionTimeoutMillis:10000,application_name:"noitra-demo-model-options-migration"});
let connected=false,open=false,stage="connect";
try {
  await client.connect(); connected=true;
  stage="migration baseline";
  const before=await client.query(`select current_database() db,current_user role,current_setting('server_version_num')::int version_num,
    (select count(*)::int from supabase_migrations.schema_migrations) migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version`);
  const state=before.rows[0];
  if(state?.db!=="postgres"||state.role!=="postgres"||Number(state.version_num)<170000) fail("HOSTED_POSTGRES_17_ADMIN_REQUIRED");
  if(Number(state.migration_count)!==273||state.latest_version!=="20261207000008") fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  await client.query("begin");open=true;
  stage="apply migration";
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; set local idle_in_transaction_session_timeout='120s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:demo-model-options',0))");
  await client.query(sql);
  stage="postconditions";
  const check=await client.query(`select
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as list_owner,
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as fail_owner,
    has_function_privilege('noitra_web',$1,'EXECUTE') as web_list,
    has_function_privilege('noitra_web',$2,'EXECUTE') as web_fail,
    not has_table_privilege('noitra_web','public.registry_groq_model_facts_candidates','SELECT') as model_facts_denied,
    not has_table_privilege('noitra_web','public.registry_groq_endpoint_facts_candidates','SELECT') as endpoint_facts_denied,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version,
    (select count(*)::int from supabase_migrations.schema_migrations) migration_count`,[listSignature,failSignature]);
  const row=check.rows[0];
  if(!row||Object.entries(row).some(([k,v])=>!(["latest_version","migration_count"].includes(k))&&v!==true)
    ||row.latest_version!==version||Number(row.migration_count)!==274) fail("DEMO_OPTIONS_MIGRATION_POSTCONDITION_FAILED");
  await client.query("commit");open=false;
  stage="committed";
  process.stdout.write(`${JSON.stringify({projectRef,migration:`${version}_${name}`,migrationCount:274,
    optionList:"owner-scoped and based on fresh account/model/API evidence",partialUsage:"saved on provider failure",
    webDirectRegistryRead:false,tls:"strict"})}\n`);
} catch(error) { if(open) await client.query("rollback").catch(()=>undefined); const message=error instanceof Error?error.message:""; process.stderr.write(`${safeCode(error)}:${stage}${message&&!/postgres(?:ql)?:|password|secret|key/iu.test(message)?`:${message.replace(/[^A-Za-z0-9 _.-]/gu,"").slice(0,120)}`:""}\n`); process.exitCode=1; }
finally { if(connected) await client.end().catch(()=>undefined); }
