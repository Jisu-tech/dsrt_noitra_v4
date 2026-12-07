import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261127000002";
const BASELINE_COUNT = 165;
const MIGRATION = "20261127000003_registry_scan_capture_fencing.sql";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || confirmation !== PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!connectionString) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const parsed = new URL(connectionString);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${ref}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com" ) && username === `postgres.${ref}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, connectionString, caFile };
}

function splitStatements(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;") {
    throw new Error(`MIGRATION_BOUNDARY_INVALID:${name}`);
  }
  if (lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error(`MIGRATION_NESTED_BOUNDARY:${name}`);
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  const body = lines.join("\n");
  const statements = [];
  let start = 0;
  let single = false;
  let double = false;
  let lineComment = false;
  let blockDepth = 0;
  let dollarTag = null;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    const next = body[i + 1];
    if (lineComment) { if (char === "\n") lineComment = false; continue; }
    if (blockDepth > 0) {
      if (char === "/" && next === "*") { blockDepth += 1; i += 1; }
      else if (char === "*" && next === "/") { blockDepth -= 1; i += 1; }
      continue;
    }
    if (dollarTag) {
      if (body.startsWith(dollarTag, i)) { i += dollarTag.length - 1; dollarTag = null; }
      continue;
    }
    if (single) { if (char === "'" && next === "'") i += 1; else if (char === "'") single = false; continue; }
    if (double) { if (char === '"' && next === '"') i += 1; else if (char === '"') double = false; continue; }
    if (char === "-" && next === "-") { lineComment = true; i += 1; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; i += 1; continue; }
    if (char === "'") { single = true; continue; }
    if (char === '"') { double = true; continue; }
    if (char === "$") {
      const tag = body.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollarTag = tag; i += tag.length - 1; continue; }
    }
    if (char === ";") {
      const text = body.slice(start, i + 1).trim();
      if (text) statements.push(text);
      start = i + 1;
    }
  }
  const remainder = body.slice(start).trim();
  if (remainder) statements.push(remainder);
  if (single || double || blockDepth !== 0 || dollarTag) throw new Error(`MIGRATION_SQL_UNTERMINATED:${name}`);
  return statements;
}

async function main() {
  const { ref, connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-scan-migration-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const baseline = await client.query(`select current_database() as database_name, current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration`);
    const current = baseline.rows[0];
    if (current.database_name !== "postgres" || current.database_role !== "postgres"
      || Number(current.server_version.split(".", 1)[0]) !== 17
      || Number(current.migration_count) !== BASELINE_COUNT || current.latest_migration !== BASELINE_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout = '5s'; set local statement_timeout = '120s'; set local idle_in_transaction_session_timeout = '180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-scan-migration-qualification',0))");
    const sql = await readFile(resolve("supabase/migrations", MIGRATION), "utf8");
    for (const statement of splitStatements(sql, MIGRATION)) {
      try { await client.query(statement); }
      catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN";
        const message = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
          ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 120).trim() : "";
        throw new Error(`MIGRATION_SQL_FAILED:${code}:${message}`);
      }
    }
    await client.query("reset role");
    const post = await client.query(`select
      to_regprocedure('private.renew_registry_sync_job(uuid,uuid,bigint,integer)') is not null as renew_rpc,
      to_regprocedure('private.read_registry_scan_manifests(uuid,uuid,bigint)') is not null as manifest_rpc,
      to_regprocedure('private.record_registry_capture_page(uuid,uuid,bigint,jsonb)') is not null as record_rpc,
      (select attnotnull = false from pg_catalog.pg_attribute where attrelid='public.registry_staging_pages'::regclass and attname='item_count' and not attisdropped) as unknown_count_allowed,
      has_function_privilege('noitra_worker','private.renew_registry_sync_job(uuid,uuid,bigint,integer)','EXECUTE') as worker_renew,
      has_function_privilege('noitra_worker','private.read_registry_scan_manifests(uuid,uuid,bigint)','EXECUTE') as worker_read,
      has_function_privilege('noitra_worker','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_record,
      not has_function_privilege('noitra_web','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as web_denied,
      not has_function_privilege('authenticated','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as authenticated_denied,
      not has_function_privilege('public','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as public_denied`);
    if (Object.values(post.rows[0]).some((value) => value !== true)) throw new Error("MIGRATION_POSTCONDITION_FAILED");
    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      to_regprocedure('private.renew_registry_sync_job(uuid,uuid,bigint,integer)') is null as renew_absent,
      to_regprocedure('private.read_registry_scan_manifests(uuid,uuid,bigint)') is null as manifest_absent,
      to_regprocedure('private.record_registry_capture_page(uuid,uuid,bigint,jsonb)') is null as record_absent,
      (select attnotnull from pg_catalog.pg_attribute where attrelid='public.registry_staging_pages'::regclass and attname='item_count' and not attisdropped) as item_count_notnull`);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_migration !== BASELINE_VERSION
      || final.renew_absent !== true || final.manifest_absent !== true || final.record_absent !== true
      || final.item_count_notnull !== true) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: current.server_version,
      migration: MIGRATION, transaction: "rolled_back", ledgerCountAfter: final.migration_count,
      latestMigrationAfter: final.latest_migration })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* Preserve the original failure. */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_REGISTRY_MIGRATION_QUALIFICATION_FAILED";
  const safe = /^[A-Za-z][A-Za-z0-9_.: -]{0,250}$/u.test(message) ? message : "HOSTED_REGISTRY_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${safe}\n`);
  process.exitCode = 1;
});
