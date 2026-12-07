import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261130000003";
const COUNT = 208;
const NAME = "20261130000004_retry_rearm_proven_unused_route_allocation.sql";
const FUNCTION = "private.move_route_allocation_units(uuid,uuid,text,text,text,bigint,text)";

function requireTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF || !connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if (url.pathname !== "/postgres" || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}` || url.port !== "5432") {
    throw new Error("DATABASE_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

async function main() {
  const config = requireTarget();
  const ca = await readFile(config.caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_INVALID");
  const sql = await readFile(resolve("supabase/migrations", NAME), "utf8");
  const lines = sql.trim().split(/\r?\n/u).filter((line) => !line.trim().startsWith("--"));
  if (lines[0]?.trim().toLowerCase() !== "begin;" || lines.at(-1)?.trim().toLowerCase() !== "commit;") {
    throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  const body = lines.slice(1, -1).join("\n");
  const client = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-retry-allocation-rearm-rollback-qualification" });
  let connected = false;
  let inTransaction = false;
  try {
    await client.connect(); connected = true;
    const baseline = (await client.query(`select current_database()='postgres' as db_ok,
      current_user='postgres' as role_ok, current_setting('server_version') like '17.%' as version_ok,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok,
      pg_catalog.to_regprocedure($3) is not null as function_exists`, [COUNT, VERSION, FUNCTION])).rows[0];
    if (!baseline || Object.values(baseline).some((value) => value !== true)) throw new Error("HOSTED_BASELINE_MISMATCH");
    const beforeDef = (await client.query("select pg_catalog.pg_get_functiondef($1::regprocedure) as definition", [FUNCTION])).rows[0].definition;
    await client.query("begin"); inTransaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; select pg_catalog.pg_advisory_xact_lock(hashtextextended('noitra:qualification:retry-allocation-rearm',0))");
    await client.query(body);
    const qualified = (await client.query(`select position('ROUTE_ALLOCATION_REARM_EVIDENCE_INVALID' in pg_catalog.pg_get_functiondef($1::regprocedure))>0 as evidence_guard,
      position('retry-rearm:' in pg_catalog.pg_get_functiondef($1::regprocedure))>0 as deterministic_rearm,
      pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_ok,
      pg_catalog.has_function_privilege('noitra_rpc_owner',p.oid,'EXECUTE') as rpc_owner_ok,
      not pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_denied,
      not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE') as anon_denied,
      not pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_denied
      from pg_catalog.pg_proc p where p.oid=$1::regprocedure`, [FUNCTION])).rows[0];
    if (!qualified || Object.values(qualified).some((value) => value !== true)) {
      process.stderr.write(`qualification-facts ${JSON.stringify(qualified ?? {})}\n`);
      throw new Error("MIGRATION_QUALIFICATION_FAILED");
    }
    await client.query("rollback"); inTransaction = false;
    const after = (await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok,
      pg_catalog.pg_get_functiondef($3::regprocedure)=$4 as function_restored`, [COUNT, VERSION, FUNCTION, beforeDef])).rows[0];
    if (!after || Object.values(after).some((value) => value !== true)) throw new Error("ROLLBACK_VERIFICATION_FAILED");
    process.stdout.write(JSON.stringify({ projectRef: REF, migration: NAME, strictTls: true,
      functionOwnerAndGrants: "verified", rollback: "verified", hostedLedgerChanged: false }) + "\n");
  } finally {
    if (inTransaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const pgCode = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code.replace(/[^A-Z0-9_]/gu, "").slice(0, 12) : "";
  const named = error instanceof Error ? error.message.replace(/[^A-Za-z0-9_: .-]/gu, " ").slice(0, 160).trim() : "";
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message)
    ? error.message : pgCode ? `DATABASE_QUALIFICATION_ERROR:${pgCode}`
      : /^[A-Z0-9_: .-]{1,160}$/u.test(named) ? named : "HOSTED_QUALIFICATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
