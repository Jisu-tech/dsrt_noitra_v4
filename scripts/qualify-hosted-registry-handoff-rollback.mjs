import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 166;
const BASELINE_VERSION = "20261127000003";
const MIGRATION = "20261127000004_registry_capture_publication_handoff.sql";

function config() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) throw new Error("HOSTED_DB_QUALIFICATION_CONFIG_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText, caFile };
}

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

async function main() {
  const { ref, urlText, caFile } = config();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-handoff-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const baseline = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    const row = baseline.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-handoff-qualification',0))");
    await client.query(migrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8")));
    await client.query("reset role");
    const post = await client.query(`select
      to_regclass('public.registry_scan_completions') is not null as completions,
      to_regclass('public.registry_publication_jobs') is not null as publication_jobs,
      to_regclass('public.registry_publication_job_events') is not null as publication_events,
      to_regprocedure('private.finish_registry_sync_capture_v1(uuid,uuid,bigint)') is not null as finish_rpc,
      to_regprocedure('private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb)') is not null as record_rpc,
      has_function_privilege('noitra_worker','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as worker_finish,
      has_function_privilege('noitra_worker','private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_record,
      not has_function_privilege('noitra_worker','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as old_recorder_revoked,
      not has_function_privilege('noitra_web','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as web_denied,
      not has_function_privilege('authenticated','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as auth_denied,
      not has_function_privilege('public','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as public_denied,
      exists(select 1 from pg_catalog.pg_constraint where conrelid='public.registry_sync_events'::regclass
        and conname='registry_sync_events_event_type_check' and pg_get_constraintdef(oid) like '%captured%') as captured_event_allowed`);
    if (Object.values(post.rows[0]).some((value) => value !== true)) throw new Error("MIGRATION_POSTCONDITION_FAILED");
    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_scan_completions') is null as completions_absent,
      to_regclass('public.registry_publication_jobs') is null as jobs_absent,
      to_regprocedure('private.finish_registry_sync_capture_v1(uuid,uuid,bigint)') is null as finish_absent,
      to_regprocedure('private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb)') is null as record_absent,
      has_function_privilege('noitra_worker','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as original_grant_restored`);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_version !== BASELINE_VERSION
      || final.completions_absent !== true || final.jobs_absent !== true || final.finish_absent !== true
      || final.record_absent !== true || final.original_grant_restored !== true) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.version, migration: MIGRATION,
      transaction: "rolled_back", migrationCountAfter: Number(final.migration_count), latestVersionAfter: final.latest_version })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve the original error */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const text = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${/^[A-Za-z][A-Za-z0-9_.: -]{0,250}$/u.test(text) ? text : "HOSTED_MIGRATION_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
