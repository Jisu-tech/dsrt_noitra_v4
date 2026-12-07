import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const version = "20261207000008";
const name = "demo_scoped_model_execution";
const signatureBegin = "private.begin_demo_model_execution_v1(uuid,uuid,uuid,text,text,uuid)";
const signatureFinish = "private.finish_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb)";
const signatureFail = "private.fail_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb)";

function fail(code) { throw new Error(code); }
function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== projectRef || process.argv[2] !== projectRef || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${projectRef}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${projectRef}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}
function migrationBody(sql) {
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
  if (error && typeof error.code === "string" && /^[0-9A-Z_]{1,32}$/u.test(error.code)) return error.code;
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  return "DEMO_MIGRATION_FAILED";
}

const { urlText, caFile } = target();
const ca = await readFile(caFile, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const migration = migrationBody(await readFile(new URL(`../supabase/migrations/${version}_${name}.sql`, import.meta.url), "utf8"));
const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 10_000, application_name: "noitra-demo-route-migration" });
let connected = false;
let open = false;
try {
  await client.connect(); connected = true;
  const before = await client.query(`select current_database() as db,current_user as role,
    current_setting('server_version_num')::integer as version_num,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
  const state = before.rows[0];
  if (state?.db !== "postgres" || state.role !== "postgres" || Number(state.version_num) < 170000) fail("HOSTED_POSTGRES_17_ADMIN_REQUIRED");
  if (Number(state.migration_count) !== 272 || state.latest_version !== "20261207000007") fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

  await client.query("begin"); open = true;
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; set local idle_in_transaction_session_timeout='120s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:demo-scoped-model-execution',0))");
  await client.query(migration);
  const after = await client.query(`select
    to_regclass('private.demo_model_execution_runs') is not null as table_ready,
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as begin_owner,
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as finish_owner,
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($3)) as fail_owner,
    has_function_privilege('noitra_web',$1,'EXECUTE') as web_begin,
    has_function_privilege('noitra_web',$2,'EXECUTE') as web_finish,
    has_function_privilege('noitra_web',$3,'EXECUTE') as web_fail,
    not has_table_privilege('noitra_web','private.demo_model_execution_runs','SELECT') as web_table_denied,
    not has_table_privilege('noitra_web','private.demo_model_execution_runs','INSERT') as web_insert_denied,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count`, [signatureBegin, signatureFinish, signatureFail]);
  const row = after.rows[0];
  if (!row || Object.entries(row).some(([key, value]) => !["latest_version", "migration_count"].includes(key) && value !== true)
    || row.latest_version !== version || Number(row.migration_count) !== 273) fail("DEMO_MIGRATION_POSTCONDITION_FAILED");
  await client.query("commit"); open = false;
  process.stdout.write(`${JSON.stringify({ projectRef, migration: `${version}_${name}`, migrationCount: 273,
    functionOwner: "noitra_rpc_owner", webFunctions: "begin/finish/fail only", directWebTableAccess: false,
    routeScope: "authenticated workspace owner; active verified Groq credential; active account-listed model; fresh official facts",
    productionReleaseGate: "unchanged", tls: "strict" })}\n`);
} catch (error) {
  if (open) await client.query("rollback").catch(() => undefined);
  process.stderr.write(`${safeCode(error)}\n`);
  process.exitCode = 1;
} finally {
  if (connected) await client.end().catch(() => undefined);
}
