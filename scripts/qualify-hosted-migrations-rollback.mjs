import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const EXPECTED_PROJECT_REF = "moikmkmowvizespxikas";
const EXPECTED_LEDGER_VERSION = "20261126000025";
const EXPECTED_LEDGER_COUNT = 157;
const MIGRATIONS = [
  "20261126000026_byok_route_approval_requests.sql",
  "20261126000027_execution_attempt_predecessor_artifact_pins.sql",
  "20261126000028_execution_plan_instance_identity.sql",
  "20261126000029_execution_node_route_queue.sql",
  "20261126000030_execution_attempt_plan_lineage.sql",
  "20261126000031_execution_artifact_plan_lineage.sql",
];

function validateTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expected = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== EXPECTED_PROJECT_REF || expected !== EXPECTED_PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (typeof databaseUrl !== "string" || !databaseUrl) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (typeof caFile !== "string" || !caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:")
    || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${ref}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, databaseUrl, caFile };
}

function migrationBody(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;") {
    throw new Error(`MIGRATION_BOUNDARY_INVALID:${name}`);
  }
  const outerBegins = lines.filter((line) => line.trim().toLowerCase() === "begin;").length;
  const outerCommits = lines.filter((line) => line.trim().toLowerCase() === "commit;").length;
  if (outerBegins !== 1 || outerCommits !== 1) throw new Error(`MIGRATION_NESTED_BOUNDARY:${name}`);
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

function splitSqlStatements(source) {
  const statements = [];
  let start = 0;
  let i = 0;
  let singleQuoted = false;
  let doubleQuoted = false;
  let lineComment = false;
  let blockDepth = 0;
  let dollarTag = null;
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (lineComment) { if (char === "\n") lineComment = false; i += 1; continue; }
    if (blockDepth > 0) {
      if (char === "/" && next === "*") { blockDepth += 1; i += 2; continue; }
      if (char === "*" && next === "/") { blockDepth -= 1; i += 2; continue; }
      i += 1; continue;
    }
    if (dollarTag) {
      if (source.startsWith(dollarTag, i)) { i += dollarTag.length; dollarTag = null; }
      else i += 1;
      continue;
    }
    if (singleQuoted) {
      if (char === "'" && next === "'") { i += 2; continue; }
      if (char === "'") singleQuoted = false;
      i += 1; continue;
    }
    if (doubleQuoted) {
      if (char === '"' && next === '"') { i += 2; continue; }
      if (char === '"') doubleQuoted = false;
      i += 1; continue;
    }
    if (char === "-" && next === "-") { lineComment = true; i += 2; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; i += 2; continue; }
    if (char === "'") { singleQuoted = true; i += 1; continue; }
    if (char === '"') { doubleQuoted = true; i += 1; continue; }
    if (char === "$") {
      const tag = source.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollarTag = tag; i += tag.length; continue; }
    }
    if (char === ";") {
      if (source.slice(start, i).trim()) statements.push({ text: source.slice(start, i + 1), start });
      start = i + 1;
    }
    i += 1;
  }
  if (source.slice(start).trim()) statements.push({ text: source.slice(start), start });
  return statements;
}

async function main() {
  const { ref, databaseUrl, caFile } = validateTarget();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString: databaseUrl,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-migrations-26-31-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const before = await client.query(`
      select current_database() as database_name, current_user as database_role,
        current_setting('server_version') as server_version,
        (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
        (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration
    `);
    const inventory = before.rows[0];
    if (inventory.database_name !== "postgres" || inventory.database_role !== "postgres"
      || Number(inventory.server_version.split(".", 1)[0]) !== 17
      || Number(inventory.migration_count) !== EXPECTED_LEDGER_COUNT
      || inventory.latest_migration !== EXPECTED_LEDGER_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout = '5s'; set local statement_timeout = '120s'; set local idle_in_transaction_session_timeout = '180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:migration-qualification:26-31',0))");

    for (const name of MIGRATIONS) {
      const roleState = await client.query("select session_user as session_user,current_user as current_user");
      if (roleState.rows[0]?.session_user !== "postgres" || roleState.rows[0]?.current_user !== "postgres") {
        throw new Error(`HOSTED_QUALIFICATION_ROLE_DRIFT:${name}:${roleState.rows[0]?.session_user}:${roleState.rows[0]?.current_user}`);
      }
      const source = await readFile(resolve("supabase/migrations", name), "utf8");
      const body = migrationBody(source, name);
      for (const statement of splitSqlStatements(body)) {
        try { await client.query(statement.text); }
        catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error
            && typeof error.code === "string" ? error.code : "UNKNOWN";
          const safeMessage = typeof error === "object" && error !== null && "message" in error
            && typeof error.message === "string" ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 120).trim() : "";
          const position = typeof error === "object" && error !== null && "position" in error
            && typeof error.position === "string" ? Number(error.position) : 0;
          const sourceLine = body.slice(0, statement.start + Math.max(0, position - 1)).split("\n").length;
          const statementType = statement.text.trim().split(/\s+/u).slice(0, 5).join(" ")
            .replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 80).trim();
          throw new Error(`MIGRATION_SQL_FAILED:${name}:line_${sourceLine}:${statementType}:${code}:${safeMessage}`);
        }
      }
      // The files are normally committed one at a time; reset SET LOCAL ROLE
      // at each boundary while retaining all DDL inside the outer rollback.
      await client.query("reset role");
      process.stdout.write(`qualified-in-transaction ${name}\n`);
    }

    const created = await client.query(`
      select
        to_regclass('private.byok_route_approval_requests') is not null as route_approvals,
        to_regclass('private.execution_plan_instances') is not null as plan_instances,
        to_regclass('private.execution_node_route_jobs') is not null as node_route_jobs,
        to_regclass('private.execution_node_route_job_events') is not null as node_route_events,
        to_regprocedure('private.claim_execution_node_route_job_v1(uuid,integer)') is not null as route_job_claim,
        to_regprocedure('private.read_execution_node_route_job_v1(uuid,uuid,uuid,bigint)') is not null as route_job_read,
        to_regprocedure('private.renew_execution_node_route_job_v1(uuid,uuid,uuid,bigint,integer)') is not null as route_job_renew,
        to_regprocedure('private.recover_expired_execution_node_route_jobs_v1(integer)') is not null as route_job_recovery,
        position('plan_execution_id' in pg_get_functiondef('private.persist_execution_node_artifact_v1(uuid,uuid,uuid,bigint,jsonb,bytea)'::regprocedure)) > 0 as artifact_writer_lineage,
        position('plan_execution_id' in pg_get_functiondef('private.read_execution_node_predecessor_artifacts_v1(uuid,uuid,uuid,bigint)'::regprocedure)) > 0 as predecessor_reader_lineage,
        position('plan_execution_id' in pg_get_functiondef('private.complete_execution_node_job(uuid,uuid,uuid,bigint)'::regprocedure)) > 0 as completion_lineage
    `);
    if (Object.values(created.rows[0]).some((value) => value !== true)) throw new Error("MIGRATION_POSTCONDITION_FAILED");

    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`
      select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
        (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
        to_regclass('private.byok_route_approval_requests') is null as route_approvals_absent,
        to_regclass('private.execution_plan_instances') is null as plan_instances_absent,
        to_regclass('private.execution_node_route_jobs') is null as node_route_jobs_absent
    `);
    const final = after.rows[0];
    if (Number(final.migration_count) !== EXPECTED_LEDGER_COUNT || final.latest_migration !== EXPECTED_LEDGER_VERSION
      || final.route_approvals_absent !== true || final.plan_instances_absent !== true
      || final.node_route_jobs_absent !== true) {
      throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: inventory.server_version,
      qualifiedMigrations: MIGRATIONS.length, transaction: "rolled_back",
      ledgerCountAfter: final.migration_count, latestMigrationAfter: final.latest_migration })}\n`);
  } finally {
    if (transactionOpen) {
      try { await client.query("rollback"); } catch { /* Keep the original qualification failure. */ }
    }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  const safeCode = /^[A-Za-z][A-Za-z0-9_.: -]{0,340}$/u.test(message) ? message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${safeCode}\n`);
  process.exitCode = 1;
});
