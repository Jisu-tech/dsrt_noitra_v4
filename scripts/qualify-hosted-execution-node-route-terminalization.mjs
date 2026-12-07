import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const MIGRATION = "20261128000004_execution_node_route_failure_terminalization.sql";
const BASELINE_VERSION = "20261128000003";
const BASELINE_COUNT = 184;

function target() {
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF
    || !urlText || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && user === `postgres.${REF}` && url.port === "5432"))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const useful = lines.map((line, i) => ({ line: line.trim(), i })).filter(({ line }) => line && !line.startsWith("--"));
  if (useful[0]?.line.toLowerCase() !== "begin;" || useful.at(-1)?.line.toLowerCase() !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) throw new Error("MIGRATION_BOUNDARY_INVALID");
  lines.splice(useful.at(-1).i, 1); lines.splice(useful[0].i, 1);
  return lines.join("\n");
}

function split(source) {
  const out = []; let start = 0; let i = 0; let single = false; let quoted = false;
  let line = false; let depth = 0; let tag = null;
  while (i < source.length) {
    const c = source[i], n = source[i + 1];
    if (line) { if (c === "\n") line = false; i++; continue; }
    if (depth) { if (c === "/" && n === "*") { depth++; i += 2; continue; } if (c === "*" && n === "/") { depth--; i += 2; continue; } i++; continue; }
    if (tag) { if (source.startsWith(tag, i)) { i += tag.length; tag = null; } else i++; continue; }
    if (single) { if (c === "'" && n === "'") { i += 2; continue; } if (c === "'") single = false; i++; continue; }
    if (quoted) { if (c === '"' && n === '"') { i += 2; continue; } if (c === '"') quoted = false; i++; continue; }
    if (c === "-" && n === "-") { line = true; i += 2; continue; }
    if (c === "/" && n === "*") { depth = 1; i += 2; continue; }
    if (c === "'") { single = true; i++; continue; }
    if (c === '"') { quoted = true; i++; continue; }
    if (c === "$") { const found = source.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0]; if (found) { tag = found; i += found.length; continue; } }
    if (c === ";") { if (source.slice(start, i).trim()) out.push(source.slice(start, i + 1)); start = i + 1; }
    i++;
  }
  if (single || quoted || depth || tag) throw new Error("MIGRATION_SQL_LEXER_UNTERMINATED_TOKEN");
  if (source.slice(start).trim()) out.push(source.slice(start));
  return out;
}

async function main() {
  const { urlText, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-route-terminalization-rollback-qualification" });
  let connected = false, transactionOpen = false;
  try {
    await client.connect(); connected = true;
    const before = await client.query(`select current_database() db,current_user role,current_setting('server_version') version,
      (select count(*)::integer from supabase_migrations.schema_migrations) count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest`);
    const base = before.rows[0];
    if (base.db !== "postgres" || base.role !== "postgres" || Number(base.version.split(".",1)[0]) !== 17
      || Number(base.count) !== BASELINE_COUNT || base.latest !== BASELINE_VERSION) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    await client.query("begin"); transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:qualify:route-terminalization-v1',0))");
    const sql = migrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8"));
    for (const statement of split(sql)) {
      try { await client.query(statement); }
      catch (error) {
        const code = typeof error?.code === "string" ? error.code : "UNKNOWN";
        const message = typeof error?.message === "string" ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0,120).trim() : "";
        throw new Error(`MIGRATION_SQL_FAILED:${code}:${message}`);
      }
    }
    await client.query("reset role");
    const post = await client.query(`select
      to_regprocedure('private.recover_expired_execution_node_route_jobs_v1(integer)') is not null as rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid='private.recover_expired_execution_node_route_jobs_v1(integer)'::regprocedure)='noitra_rpc_owner' as owner_ok,
      has_function_privilege('noitra_worker','private.recover_expired_execution_node_route_jobs_v1(integer)','EXECUTE') as worker_exec,
      not has_function_privilege('noitra_web','private.recover_expired_execution_node_route_jobs_v1(integer)','EXECUTE') as web_denied,
      position('ExecutionFailed' in pg_get_functiondef('private.recover_expired_execution_node_route_jobs_v1(integer)'::regprocedure))>0 as closes_run,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.run_lanes'::regclass
        and t.tgname='request_execution_lane_sibling_cancellation' and not t.tgisinternal
        and position('cancel_requested' in pg_get_functiondef(t.tgfoid))>0) as uses_lane_trigger`);
    if (Object.values(post.rows[0]).some((value) => value !== true)) throw new Error("MIGRATION_POSTCONDITION_FAILED");
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest,
      position('ExecutionFailed' in pg_get_functiondef('private.recover_expired_execution_node_route_jobs_v1(integer)'::regprocedure))=0 as restored`);
    if (Number(after.rows[0].count) !== BASELINE_COUNT || after.rows[0].latest !== BASELINE_VERSION || !after.rows[0].restored) {
      throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: base.version, qualifiedMigration: "20261128000004",
      transaction: "rolled_back", ledgerCountAfter: Number(after.rows[0].count), latestMigrationAfter: after.rows[0].latest })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* Preserve initial error. */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${/^[A-Za-z][A-Za-z0-9_.: -]{0,340}$/u.test(message) ? message : "HOSTED_MIGRATION_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
