import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261130000001";
const BASELINE_COUNT = 206;
const MIGRATIONS = [
  "20261130000002_budget_accounts_record_actual_overage.sql",
  "20261130000003_execution_known_not_sent_allocation_return.sql",
];

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || confirmation !== PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    || url.pathname !== "/postgres" || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${PROJECT_REF}` || url.port !== "5432") {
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

function statements(source) {
  const out = [];
  let start = 0, i = 0, single = false, double = false, line = false, block = 0, dollar = null;
  while (i < source.length) {
    const c = source[i], n = source[i + 1];
    if (line) { if (c === "\n") line = false; i++; continue; }
    if (block) {
      if (c === "/" && n === "*") { block++; i += 2; continue; }
      if (c === "*" && n === "/") { block--; i += 2; continue; }
      i++; continue;
    }
    if (dollar) { if (source.startsWith(dollar, i)) { i += dollar.length; dollar = null; } else i++; continue; }
    if (single) { if (c === "'" && n === "'") { i += 2; continue; } if (c === "'") single = false; i++; continue; }
    if (double) { if (c === '"' && n === '"') { i += 2; continue; } if (c === '"') double = false; i++; continue; }
    if (c === "-" && n === "-") { line = true; i += 2; continue; }
    if (c === "/" && n === "*") { block = 1; i += 2; continue; }
    if (c === "'") { single = true; i++; continue; }
    if (c === '"') { double = true; i++; continue; }
    if (c === "$") {
      const tag = source.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollar = tag; i += tag.length; continue; }
    }
    if (c === ";") { if (source.slice(start, i).trim()) out.push(source.slice(start, i + 1)); start = i + 1; }
    i++;
  }
  if (source.slice(start).trim()) out.push(source.slice(start));
  if (single || double || block || dollar) throw new Error("MIGRATION_SQL_UNTERMINATED_TOKEN");
  return out;
}

async function main() {
  const config = target();
  const ca = await readFile(config.caFile, "utf8");
  const client = new Client({ connectionString: config.connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-known-not-sent-settlement-rollback-qualification" });
  let connected = false, inTransaction = false;
  try {
    await client.connect(); connected = true;
    const before = await client.query(`select current_database() as db, current_user as role,
      current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest`);
    const baseline = before.rows[0];
    if (baseline.db !== "postgres" || baseline.role !== "postgres"
      || Number(baseline.version.split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest !== BASELINE_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    await client.query("begin"); inTransaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; set local idle_in_transaction_session_timeout='120s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:qualification:known-not-sent-settlement',0))");
    for (const name of MIGRATIONS) {
      const sql = bodyOf(await readFile(resolve("supabase/migrations", name), "utf8"), name);
      for (const statement of statements(sql)) {
        try { await client.query(statement); }
        catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error
            && typeof error.code === "string" ? error.code : "UNKNOWN";
          const detail = typeof error === "object" && error !== null && "message" in error
            && typeof error.message === "string"
            ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 120).trim() : "";
          const command = statement.trim().split(/\s+/u).slice(0, 5).join(" ")
            .replace(/[^A-Za-z0-9_]/gu, " ").trim().replace(/\s+/gu, "_");
          throw new Error(`MIGRATION_SQL_FAILED:${name}:${command}:${code}:${detail}`);
        }
      }
      await client.query("reset role");
      process.stdout.write(`qualified-in-transaction ${name}\n`);
    }
    const qualified = await client.query(`
      select not exists (select 1 from pg_catalog.pg_constraint c
        where c.conrelid='public.budget_accounts'::regclass and c.conname='budget_accounts_check1') as overage_allowed,
        p.oid is not null as settlement_rpc_exists,
        pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as rpc_owner_correct,
        pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_can_execute,
        not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_cannot_execute,
        position('KNOWN_NOT_SENT_EVIDENCE_INVALID' in pg_catalog.pg_get_functiondef(p.oid))>0 as evidence_checked,
        position('private.move_route_allocation_units' in pg_catalog.pg_get_functiondef(p.oid))>0 as allocations_moved
       from pg_catalog.pg_proc p
       where p.oid=pg_catalog.to_regprocedure('private.settle_known_not_sent_execution_attempt_v1(uuid,uuid,uuid,bigint,uuid)')`);
    if (!qualified.rows[0] || Object.values(qualified.rows[0]).some((value) => value !== true)) {
      process.stderr.write(`qualification-facts ${JSON.stringify(qualified.rows[0] ?? {})}\n`);
      throw new Error("HOSTED_MIGRATION_QUALIFICATION_FAILED");
    }
    await client.query("rollback"); inTransaction = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      pg_catalog.to_regprocedure('private.settle_known_not_sent_execution_attempt_v1(uuid,uuid,uuid,bigint,uuid)') is null as rpc_rolled_back,
      exists (select 1 from pg_catalog.pg_constraint c where c.conrelid='public.budget_accounts'::regclass
        and c.conname='budget_accounts_check1') as overage_constraint_rolled_back`);
    if (Number(after.rows[0]?.migration_count) !== BASELINE_COUNT || after.rows[0]?.latest !== BASELINE_VERSION
      || after.rows[0]?.rpc_rolled_back !== true || after.rows[0]?.overage_constraint_rolled_back !== true) {
      throw new Error("HOSTED_ROLLBACK_VERIFICATION_FAILED");
    }
    process.stdout.write("rollback-verified hosted ledger unchanged; no migration applied\n");
  } finally {
    if (inTransaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Za-z0-9_: .-]{1,220}$/u.test(error.message)
    ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  console.error(message);
  process.exitCode = 1;
});
