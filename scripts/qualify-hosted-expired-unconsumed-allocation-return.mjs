import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261130000008";
const BASELINE_COUNT = 213;
const MIGRATION = "20261130000009_expired_unconsumed_attempt_allocation_return.sql";
const HELPER = "private.release_unconsumed_expired_execution_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamp with time zone)";
const TRIGGER_FN = "private.release_unconsumed_expired_attempts_on_job_recovery_v1()";

function target() {
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (process.env.SUPABASE_PROJECT_REF !== REF
    || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF
    || !connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_INVALID");
  const url = new URL(connectionString);
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}`) {
    throw new Error("HOSTED_DATABASE_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function splitSql(source) {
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

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

async function main() {
  const config = target();
  const ca = await readFile(config.caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-expired-unconsumed-return-qualification" });
  let connected = false, inTransaction = false;
  try {
    await client.connect(); connected = true;
    const before = (await client.query(`select current_database() as db, current_user as role,
      current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      not exists (select 1 from pg_catalog.pg_trigger where tgrelid='private.execution_node_jobs'::regclass
        and tgname='execution_node_attempt_pre_send_recovery') as trigger_absent`)).rows[0];
    if (before.db !== "postgres" || before.role !== "postgres" || !before.version.startsWith("17.")
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest !== BASELINE_VERSION
      || before.trigger_absent !== true) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");

    await client.query("begin"); inTransaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; set local idle_in_transaction_session_timeout='120s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:qualification:expired-unconsumed-return',0))");
    for (const statement of splitSql(migrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8")))) {
      try { await client.query(statement); }
      catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "UNKNOWN";
        const message = typeof error === "object" && error !== null && "message" in error
          ? String(error.message).replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 100).trim() : "";
        throw new Error(`MIGRATION_SQL_FAILED:${code}:${message}`);
      }
    }
    await client.query("reset role");
    const qualified = (await client.query(`select p.oid is not null as recovery_function_present,
      pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as recovery_owner_correct,
      p.prosecdef as recovery_security_definer,
      not pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_denied,
      not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      t.tgname is not null as trigger_present,
      exists(select 1 from pg_catalog.pg_proc tp where tp.oid=t.tgfoid
        and tp.proname='release_unconsumed_expired_attempts_on_job_recovery_v1') as trigger_function_matches,
      not pg_catalog.has_function_privilege('postgres',pg_catalog.to_regprocedure($1),'EXECUTE') as migration_role_execute_revoked,
      pg_catalog.to_regprocedure('private.reconcile_expired_execution_attempt_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamp with time zone)') is not null as consumed_send_recovery_preserved
      from pg_catalog.pg_proc p cross join pg_catalog.pg_trigger t
      where p.oid=pg_catalog.to_regprocedure($2)
        and t.tgrelid='private.execution_node_jobs'::regclass and t.tgname='execution_node_attempt_pre_send_recovery'`,
    [TRIGGER_FN,HELPER])).rows[0];
    if (!qualified || Object.values(qualified).some((value) => value !== true)) {
      throw new Error("HOSTED_MIGRATION_QUALIFICATION_FAILED");
    }
    await client.query("rollback"); inTransaction = false;
    const after = (await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      not exists (select 1 from pg_catalog.pg_trigger where tgrelid='private.execution_node_jobs'::regclass
        and tgname='execution_node_attempt_pre_send_recovery') as trigger_rolled_back,
      pg_catalog.to_regprocedure($1) is null as function_rolled_back`, [TRIGGER_FN])).rows[0];
    if (Number(after.migration_count) !== BASELINE_COUNT || after.latest !== BASELINE_VERSION
      || after.trigger_rolled_back !== true || after.function_rolled_back !== true) {
      throw new Error("HOSTED_ROLLBACK_VERIFICATION_FAILED");
    }
    process.stdout.write(JSON.stringify({ projectRef: REF, serverVersion: before.version,
      migration: MIGRATION, strictTls: true, transaction: "qualified_and_rolled_back",
      ledgerUnchanged: true, runtimeAllocationScenariosQualified: false }) + "\n");
  } finally {
    if (inTransaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Za-z0-9_: .-]{1,220}$/u.test(error.message)
    ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
