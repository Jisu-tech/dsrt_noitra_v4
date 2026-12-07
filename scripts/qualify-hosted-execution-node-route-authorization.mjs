import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261128000001";
const BASELINE_COUNT = 182;
const MIGRATIONS = [
  "20261128000002_execution_data_classification_dispatch_proof.sql",
  "20261128000003_execution_node_route_authorization_v1.sql",
];

function targetConfig() {
  const expectedRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const configuredRef = process.env.SUPABASE_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (expectedRef !== PROJECT_REF || configuredRef !== PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!connectionString || !caFile) throw new Error("STRICT_TLS_ADMIN_CONFIGURATION_REQUIRED");
  const parsed = new URL(connectionString);
  const user = decodeURIComponent(parsed.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${PROJECT_REF}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com") && user === `postgres.${PROJECT_REF}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}

function bodyOf(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;") {
    throw new Error(`MIGRATION_BOUNDARY_INVALID:${name}`);
  }
  if (lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error(`MIGRATION_NESTED_BOUNDARY:${name}`);
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

function statementsOf(source) {
  const statements = [];
  let start = 0;
  let index = 0;
  let single = false;
  let quoted = false;
  let lineComment = false;
  let blockDepth = 0;
  let dollarTag = null;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; index += 1; continue; }
    if (blockDepth) {
      if (char === "/" && next === "*") { blockDepth += 1; index += 2; continue; }
      if (char === "*" && next === "/") { blockDepth -= 1; index += 2; continue; }
      index += 1; continue;
    }
    if (dollarTag) {
      if (source.startsWith(dollarTag, index)) { index += dollarTag.length; dollarTag = null; }
      else index += 1;
      continue;
    }
    if (single) {
      if (char === "'" && next === "'") { index += 2; continue; }
      if (char === "'") single = false;
      index += 1; continue;
    }
    if (quoted) {
      if (char === '"' && next === '"') { index += 2; continue; }
      if (char === '"') quoted = false;
      index += 1; continue;
    }
    if (char === "-" && next === "-") { lineComment = true; index += 2; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; index += 2; continue; }
    if (char === "'") { single = true; index += 1; continue; }
    if (char === '"') { quoted = true; index += 1; continue; }
    if (char === "$") {
      const tag = source.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollarTag = tag; index += tag.length; continue; }
    }
    if (char === ";") {
      if (source.slice(start, index).trim()) statements.push(source.slice(start, index + 1));
      start = index + 1;
    }
    index += 1;
  }
  if (source.slice(start).trim()) statements.push(source.slice(start));
  if (single || quoted || blockDepth || dollarTag) throw new Error("MIGRATION_SQL_LEXER_UNTERMINATED_TOKEN");
  return statements;
}

function safeError(error) {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code : "UNKNOWN";
  const message = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
    ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 120).trim() : "";
  return `${code}:${message}`;
}

async function main() {
  const { connectionString, caFile } = targetConfig();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-route-authorization-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const before = await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration`);
    const baseline = before.rows[0];
    if (baseline.database_name !== "postgres" || baseline.database_role !== "postgres"
      || Number(baseline.server_version.split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest_migration !== BASELINE_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:qualify:execution-node-route-authorization-v1',0))");
    for (const name of MIGRATIONS) {
      const source = await readFile(resolve("supabase/migrations", name), "utf8");
      const body = bodyOf(source, name);
      for (const statement of statementsOf(body)) {
        try { await client.query(statement); }
        catch (error) { throw new Error(`MIGRATION_SQL_FAILED:${name}:${safeError(error)}`); }
      }
      await client.query("reset role");
      process.stdout.write(`qualified-in-transaction ${name}\n`);
    }
    const post = await client.query(`select
      to_regprocedure('private.verify_future_input_token_fit_v1(uuid,jsonb,jsonb,jsonb,jsonb,jsonb,jsonb)') is not null as future_fit_verifier,
      to_regprocedure('private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)') is not null as authorization_rpc,
      (select r.rolname from pg_catalog.pg_proc p join pg_catalog.pg_roles r on r.oid=p.proowner
        where p.oid='private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)'::regprocedure)='noitra_rpc_owner' as owner_ok,
      has_function_privilege('noitra_worker','private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)','EXECUTE') as worker_execute,
      has_function_privilege('noitra_web','private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)','EXECUTE') as web_execute,
      has_function_privilege('authenticated','private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)','EXECUTE') as authenticated_execute,
      has_function_privilege('anon','private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)','EXECUTE') as anon_execute,
      position('predecessorArtifacts' in pg_get_functiondef('private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)'::regprocedure))>0 as artifact_digest_bound,
      position('futureInputBoundDigest' in pg_get_functiondef('private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)'::regprocedure))>0 as future_bound_checked`);
    const checks = post.rows[0];
    if (!checks.future_fit_verifier || !checks.authorization_rpc || !checks.owner_ok || !checks.worker_execute
      || checks.web_execute || checks.authenticated_execute || checks.anon_execute
      || !checks.artifact_digest_bound || !checks.future_bound_checked) {
      throw new Error("MIGRATION_POSTCONDITION_FAILED");
    }

    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      to_regprocedure('private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)') is null as authorization_rpc_absent`);
    const result = after.rows[0];
    if (Number(result.migration_count) !== BASELINE_COUNT || result.latest_migration !== BASELINE_VERSION
      || result.authorization_rpc_absent !== true) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, serverVersion: baseline.server_version,
      qualifiedMigrations: MIGRATIONS.length, transaction: "rolled_back",
      ledgerCountAfter: Number(result.migration_count), latestMigrationAfter: result.latest_migration })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* Preserve the original failure. */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${/^[A-Za-z][A-Za-z0-9_.: -]{0,340}$/u.test(message) ? message : "HOSTED_MIGRATION_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
