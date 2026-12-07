import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const version = "20261207000011";
const name = "demo_vault_decrypt_scope";
const decryptSignature = "vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)";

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
  return "DEMO_VAULT_SCOPE_MIGRATION_FAILED";
}

const { urlText, caFile } = target();
const ca = await readFile(caFile, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const sql = migrationBody(await readFile(new URL(`../supabase/migrations/${version}_${name}.sql`, import.meta.url), "utf8"));
const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 10_000, application_name: "noitra-demo-vault-scope-migration" });
let connected = false;
let open = false;
try {
  await client.connect(); connected = true;
  const before = await client.query(`select current_database() as db,current_user as role,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
  const state = before.rows[0];
  if (state?.db !== "postgres" || state.role !== "postgres") fail("HOSTED_POSTGRES_ADMIN_REQUIRED");
  if (Number(state.migration_count) !== 275 || state.latest_version !== "20261207000010") fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

  await client.query("begin"); open = true;
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='60s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:demo-vault-decrypt-scope',0))");
  await client.query(sql);
  const after = await client.query(`select
    (select pg_catalog.pg_get_userbyid(c.relowner)='noitra_rpc_owner' and c.relrowsecurity
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
      where n.nspname='private' and c.relname='demo_model_execution_runs') as table_owner_restored,
    has_function_privilege('noitra_rpc_owner',$1,'EXECUTE') as rpc_owner_can_decrypt,
    not has_function_privilege('noitra_web',$1,'EXECUTE') as web_decrypt_denied,
    not has_function_privilege('noitra_web_login',$1,'EXECUTE') as web_login_decrypt_denied,
    not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_decrypt_denied,
    not has_function_privilege('noitra_worker_login',$1,'EXECUTE') as worker_login_decrypt_denied,
    not has_function_privilege('anon',$1,'EXECUTE') as anon_decrypt_denied,
    not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_decrypt_denied,
    not has_table_privilege('noitra_web','private.demo_model_execution_runs','SELECT') as web_run_select_denied,
    not has_table_privilege('noitra_web','private.demo_model_execution_runs','INSERT') as web_run_insert_denied,
    not has_table_privilege('noitra_worker','private.demo_model_execution_runs','SELECT') as worker_run_select_denied,
    not has_table_privilege('noitra_worker','private.demo_model_execution_runs','INSERT') as worker_run_insert_denied,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count`, [decryptSignature]);
  const row = after.rows[0];
  if (!row || Object.entries(row).some(([key, value]) => !["latest_version", "migration_count"].includes(key) && value !== true)
    || row.latest_version !== version || Number(row.migration_count) !== 276) fail("DEMO_VAULT_SCOPE_POSTCONDITION_FAILED");
  await client.query("commit"); open = false;
  process.stdout.write(`${JSON.stringify({ projectRef, migration: `${version}_${name}`, migrationCount: 276,
    tableOwner: "noitra_rpc_owner", rowLevelSecurity: "enabled", vaultDecrypt: "noitra_rpc_owner only",
    directWebAndWorkerSecretAndRunTableAccess: "denied", productionReleaseGate: "unchanged", tls: "strict" })}\n`);
} catch (error) {
  if (open) await client.query("rollback").catch(() => undefined);
  process.stderr.write(`${safeCode(error)}\n`);
  process.exitCode = 1;
} finally {
  if (connected) await client.end().catch(() => undefined);
}
