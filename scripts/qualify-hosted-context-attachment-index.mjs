import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261129000001";
const BASELINE_COUNT = 201;
const MIGRATION = "20261129000002_context_attachment_index_publish.sql";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const url = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT || process.argv[2] !== PROJECT) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!url || !caFile) throw new Error("STRICT_TLS_ADMIN_CONFIGURATION_REQUIRED");
  const parsed = new URL(url);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if (!(parsed.protocol === "postgres:" || parsed.protocol === "postgresql:")
    || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${PROJECT}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${PROJECT}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { url, caFile };
}

async function main() {
  const { url, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-context-attachment-index-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const before = await client.query(`select current_database() as db, current_user as role,
      current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest`);
    const state = before.rows[0];
    if (state.db !== "postgres" || state.role !== "postgres"
      || Number(state.version.split(".", 1)[0]) !== 17
      || Number(state.migration_count) !== BASELINE_COUNT || state.latest !== BASELINE_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    const source = (await readFile(resolve("supabase/migrations", MIGRATION), "utf8"))
      .replace(/^\uFEFF/u, "").replace(/^\s*--[^\r\n]*(?:\r?\n|$)/gmu, "").trim();
    if (!source.startsWith("begin;") || !source.endsWith("commit;")) throw new Error("MIGRATION_BOUNDARY_INVALID");
    const body = source.slice("begin;".length, -"commit;".length);
    await client.query("begin");
    transactionOpen = true;
    await client.query(`set local lock_timeout='5s'; set local statement_timeout='120s';
      set local idle_in_transaction_session_timeout='180s';
      select pg_advisory_xact_lock(hashtextextended('noitra:context-attachment-index-qualification',0))`);
    await client.query(body);

    const checks = await client.query(`select
      (select r.rolname='noitra_rpc_owner' from pg_proc p join pg_roles r on r.oid=p.proowner
       where p.oid='private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)'::regprocedure) as owner_ok,
      (select p.prosecdef and p.proconfig @> array['search_path=""'] from pg_proc p
       where p.oid='private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)'::regprocedure) as definer_ok,
      has_function_privilege('noitra_worker','private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)','EXECUTE') as worker_execute,
      has_function_privilege('noitra_web','private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)','EXECUTE') as web_execute,
      has_function_privilege('anon','private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)','EXECUTE') as anon_execute,
      has_function_privilege('authenticated','private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)','EXECUTE') as authenticated_execute,
      not exists(select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where p.oid='private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)'::regprocedure
          and a.grantee=0 and a.privilege_type='EXECUTE') as public_execute,
      position('jsonb_array_length(v_input->''attachments'') <> 0' in pg_get_functiondef('private.publish_context_index(uuid,uuid,uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure))=0 as task_publisher_extended,
      to_regprocedure('private.read_context_attachment_source(uuid,uuid,uuid,uuid,uuid,bigint,uuid,uuid,bigint)') is not null as source_reader_present`);
    if (checks.rows[0].owner_ok !== true || checks.rows[0].definer_ok !== true
      || checks.rows[0].worker_execute !== true || checks.rows[0].web_execute !== false
      || checks.rows[0].anon_execute !== false || checks.rows[0].authenticated_execute !== false
      || checks.rows[0].public_execute !== true || checks.rows[0].task_publisher_extended !== true
      || checks.rows[0].source_reader_present !== true) throw new Error("MIGRATION_POSTCONDITION_FAILED");

    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regprocedure('private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)') is null as function_absent`);
    if (Number(after.rows[0].migration_count) !== BASELINE_COUNT || after.rows[0].latest !== BASELINE_VERSION
      || after.rows[0].function_absent !== true) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT, serverVersion: state.version,
      migration: MIGRATION, transaction: "rolled_back", ledgerCountAfter: after.rows[0].migration_count,
      latestMigrationAfter: after.rows[0].latest })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* Preserve the primary error. */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message.replace(/[^A-Za-z0-9_:. -]/gu, " ").slice(0, 200) : "UNKNOWN";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
