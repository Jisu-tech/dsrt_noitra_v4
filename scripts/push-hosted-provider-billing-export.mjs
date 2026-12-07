import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261127000018";
const BASELINE_COUNT = 180;
const BASELINE_VERSION = "20261127000017";
const MIGRATION = `${VERSION}_provider_billing_export_uploads.sql`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const RPCS = {
  begin: "private.begin_provider_billing_export_upload_v1(uuid,uuid,jsonb)",
  commit: "private.commit_provider_billing_export_upload_v1(uuid,uuid,uuid,uuid,text,text,integer)",
  ownerRead: "private.read_provider_billing_export_upload_for_owner_v1(uuid,uuid,uuid)",
  ownerList: "private.list_provider_billing_export_uploads_for_owner_v1(uuid,uuid)",
  storageRead: "private.read_provider_billing_export_upload_for_storage_v1(uuid,uuid,uuid,uuid)",
};
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function parseEnv(source) {
  const entries = new Map();
  for (const line of source.split(/\r?\n/u)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))) value = value.slice(1, -1);
    entries.set(match[1], value);
  }
  return entries;
}

function databaseUrl(value, role) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  let url;
  try { url = new URL(value); } catch { fail("DATABASE_URL_INVALID"); }
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || url.hostname.endsWith(".pooler.supabase.com") && username === `${role}.${REF}` && url.port === "5432")) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

async function connect(url, ca, name) {
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: name });
  await client.connect();
  return client;
}

async function verifyBucket(storageUrl, serviceKey) {
  if (!storageUrl || !serviceKey) fail("STORAGE_CONFIGURATION_REQUIRED");
  const url = new URL(storageUrl);
  if (url.protocol !== "https:" || url.hostname !== `${REF}.supabase.co` || url.pathname !== "/" || url.search || url.hash) {
    fail("STORAGE_PROJECT_MISMATCH");
  }
  let response;
  try {
    response = await fetch(new URL("/storage/v1/bucket", url), {
      headers: { apikey: serviceKey, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
  } catch { fail("STORAGE_BUCKET_CHECK_FAILED"); }
  if (!response.ok) fail(`STORAGE_BUCKET_CHECK_HTTP_${response.status}`);
  const buckets = await response.json().catch(() => null);
  const bucket = Array.isArray(buckets) ? buckets.find((item) => item?.id === "noitra-billing-source") : null;
  if (!bucket || bucket.name !== "noitra-billing-source" || bucket.public !== false || bucket.file_size_limit !== 8_388_608) {
    fail("BILLING_BUCKET_CONFIGURATION_MISMATCH");
  }
}

async function repairLedger(adminUrl, ca) {
  const client = await connect(adminUrl, ca, "noitra-provider-billing-export-ledger-repair");
  let transaction = false;
  try {
    await client.query("begin"); transaction = true;
    await client.query("set transaction isolation level serializable");
    await client.query("lock table supabase_migrations.schema_migrations in exclusive mode");
    const result = await client.query(`select count(*)::integer as count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as present,
      to_regclass('private.provider_billing_export_uploads') is not null as table_present,
      to_regprocedure($2) is not null as rpc_present from supabase_migrations.schema_migrations`, [VERSION, RPCS.begin]);
    const row = result.rows[0];
    if (Number(row.count) === BASELINE_COUNT + 1 && row.latest === VERSION && row.present && row.table_present && row.rpc_present) {
      await client.query("commit"); transaction = false; return "already_registered";
    }
    if (Number(row.count) !== BASELINE_COUNT || row.latest !== BASELINE_VERSION || row.present || !row.table_present || !row.rpc_present) {
      fail("MIGRATION_LEDGER_REPAIR_BASELINE_MISMATCH");
    }
    await client.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,null,$2)",
      [VERSION, MIGRATION.replace(/^\d{14}_|\.sql$/gu, "")]);
    await client.query("commit"); transaction = false;
    return "exact_sql_fallback";
  } catch (error) {
    if (transaction) await client.query("rollback").catch(() => undefined);
    throw error;
  } finally { await client.end(); }
}

async function repairLedgerWithCli(adminUrl) {
  await mkdir(CACHE, { recursive: true });
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), "--workdir", process.cwd(),
    "migration", "repair", VERSION, "--status", "applied", "--db-url", adminUrl, "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) fail("SUPABASE_MIGRATION_LEDGER_REPAIR_FAILED");
}

async function assertPostState(adminUrl, ca, webUrl) {
  const admin = await connect(adminUrl, ca, "noitra-provider-billing-export-post-push");
  let owner;
  try {
    const result = await admin.query(`select current_user as role,current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regclass('private.provider_billing_export_uploads') is not null as table_present,
      (select relrowsecurity from pg_catalog.pg_class where oid='private.provider_billing_export_uploads'::regclass) as rls_enabled,
      to_regclass('private.provider_billing_export_upload_events') is not null as events_present,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_begin,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_list,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_begin_denied,
      has_function_privilege('noitra_worker',$3,'EXECUTE') as worker_commit,
      has_function_privilege('noitra_worker',$4,'EXECUTE') as worker_storage_read,
      not has_table_privilege('noitra_web','private.provider_billing_export_uploads','SELECT') as web_table_read_denied,
      not has_table_privilege('noitra_worker','private.provider_billing_export_uploads','SELECT') as worker_table_read_denied,
      has_table_privilege('noitra_rpc_owner','public.workspaces','REFERENCES') as ddl_reference_grant_revoked,
      not has_schema_privilege('noitra_rpc_owner','auth','USAGE') as auth_schema_ungranted
      from pg_catalog.pg_roles limit 1`, [RPCS.begin, RPCS.ownerList, RPCS.commit, RPCS.storageRead]);
    const row = result.rows[0];
    if (row.role !== "postgres" || Number(row.version.split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest !== VERSION || row.table_present !== true
      || row.rls_enabled !== true || row.events_present !== true || row.web_begin !== true || row.web_list !== true
      || row.worker_begin_denied !== true || row.worker_commit !== true || row.worker_storage_read !== true
      || row.web_table_read_denied !== true || row.worker_table_read_denied !== true
      || row.ddl_reference_grant_revoked !== false || row.auth_schema_ungranted !== true) fail("HOSTED_POST_PUSH_PRIVILEGE_OR_LEDGER_CHECK_FAILED");
    const found = await admin.query(`select m.user_id,m.workspace_id from public.memberships m
      join public.workspaces w on w.id=m.workspace_id join auth.users u on u.id=m.user_id
      where m.role='owner' and m.state='active' and w.state='active' and u.email_confirmed_at is not null
      order by m.created_at limit 1`);
    if (found.rows.length !== 1) fail("CONFIRMED_OWNER_NOT_FOUND");
    owner = found.rows[0];
  } finally { await admin.end(); }

  const web = await connect(webUrl, ca, "noitra-provider-billing-export-web-readback");
  try {
    const result = await web.query("select current_user as role,private.list_provider_billing_export_uploads_for_owner_v1($1::uuid,$2::uuid) as result",
      [owner.user_id, owner.workspace_id]);
    const row = result.rows[0];
    if (!new Set(["noitra_web_login", `noitra_web_login.${REF}`]).has(String(row?.role))
      || row.result?.schemaVersion !== 1 || !Array.isArray(row.result.uploads) || row.result.uploads.length !== 0) {
      fail("RESTRICTED_WEB_LIST_READBACK_INVALID");
    }
  } finally { await web.end(); }
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const adminUrl = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL, "postgres");
  const webUrl = databaseUrl(process.env.WEB_DATABASE_URL, "noitra_web_login");
  const caPath = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caPath) fail("DATABASE_CA_FILE_REQUIRED");
  const ca = await readFile(caPath, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const workerEnv = parseEnv(await readFile(".env.worker", "utf8"));
  await verifyBucket(workerEnv.get("NEXT_PUBLIC_SUPABASE_URL"), workerEnv.get("NOITRA_STORAGE_SERVICE_KEY"));
  const migration = await readFile(resolve("supabase/migrations", MIGRATION), "utf8");
  const migrationSha256 = createHash("sha256").update(migration).digest("hex");

  phase = "hosted_baseline_check";
  const baseline = await connect(adminUrl, ca, "noitra-provider-billing-export-pre-push");
  try {
    const result = await baseline.query(`select current_user as role,current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regclass('private.provider_billing_export_uploads') is not null as table_present,
      to_regprocedure($1) is not null as rpc_present from pg_catalog.pg_roles limit 1`, [RPCS.begin]);
    const row = result.rows[0];
    if (row.role !== "postgres" || Number(row.version.split(".", 1)[0]) !== 17
      || Number(row.count) !== BASELINE_COUNT || row.latest !== BASELINE_VERSION || row.table_present || row.rpc_present) {
      fail("HOSTED_BASELINE_MISMATCH");
    }
  } finally { await baseline.end(); }

  phase = "apply_exact_migration";
  const apply = await connect(adminUrl, ca, "noitra-provider-billing-export-migration-apply");
  try { await apply.query(migration); }
  finally { await apply.end(); }

  phase = "register_migration_ledger";
  try { await repairLedgerWithCli(adminUrl); }
  catch { await repairLedger(adminUrl, ca); }

  phase = "post_push_verification";
  await assertPostState(adminUrl, ca, webUrl);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: VERSION, migrationSha256, serverMajor: 17,
    ledgerRows: BASELINE_COUNT + 1, privateBucket: "noitra-billing-source", restrictedOwnerReadback: true,
    directTableReadsDenied: true, reviewRequiredOnly: true })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : "HOSTED_MIGRATION_FAILED";
  process.stderr.write(`${message}:${phase}\n`);
  process.exitCode = 1;
});
