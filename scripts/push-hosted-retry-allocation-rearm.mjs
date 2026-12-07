import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASE_VERSION = "20261130000003";
const BASE_COUNT = 208;
const TARGET_VERSION = "20261130000004";
const TARGET_COUNT = 209;
const MIGRATION = "20261130000004_retry_rearm_proven_unused_route_allocation.sql";
const FUNCTION = "private.move_route_allocation_units(uuid,uuid,text,text,text,bigint,text)";
const SUPABASE_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function fail(code) { throw new Error(code); }
function configuration() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) fail("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if (url.pathname !== "/postgres" || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}` || url.port !== "5432") fail("DATABASE_TARGET_INVALID");
  return { connectionString, caFile };
}
function cli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const found = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])].sort();
  if (JSON.stringify(found) !== JSON.stringify([MIGRATION])) fail("UNEXPECTED_PENDING_MIGRATION_SET");
}
function verify(row, code) { if (!row || Object.values(row).some((value) => value !== true)) fail(code); }

async function main() {
  const config = configuration();
  const ca = await readFile(config.caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_INVALID");
  const qualification = spawnSync(process.execPath,
    ["--env-file-if-exists=.env", "scripts/qualify-hosted-retry-allocation-rearm.mjs", REF], {
      cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
    });
  if (qualification.error || qualification.status !== 0) fail("ROLLBACK_QUALIFICATION_REQUIRED");

  const beforeClient = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-retry-allocation-rearm-pre-push" });
  try {
    await beforeClient.connect();
    const before = (await beforeClient.query(`select current_user='postgres' as admin_role,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok,
      pg_catalog.to_regprocedure($3) is not null as function_present,
      position('ROUTE_ALLOCATION_ALREADY_INITIALIZED' in pg_catalog.pg_get_functiondef($3::regprocedure))>0 as legacy_rearm_block` ,
      [BASE_COUNT, BASE_VERSION, FUNCTION])).rows[0];
    verify(before, "HOSTED_PRE_PUSH_BASELINE_MISMATCH");
  } finally { await beforeClient.end(); }

  cli(["db", "push", "--dry-run"], config.connectionString);
  cli(["db", "push"], config.connectionString);

  const afterClient = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-retry-allocation-rearm-post-push" });
  try {
    await afterClient.connect();
    const after = (await afterClient.query(`select current_user='postgres' as admin_role,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok,
      position('ROUTE_ALLOCATION_REARM_EVIDENCE_INVALID' in pg_catalog.pg_get_functiondef($3::regprocedure))>0 as evidence_guard,
      position('retry-rearm:' in pg_catalog.pg_get_functiondef($3::regprocedure))>0 as rearm_key,
      pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_ok,
      pg_catalog.has_function_privilege('noitra_rpc_owner',p.oid,'EXECUTE') as rpc_owner_ok,
      not pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_denied,
      not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE') as anon_denied,
      not pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_denied
      from pg_catalog.pg_proc p where p.oid=$3::regprocedure`,
      [TARGET_COUNT, TARGET_VERSION, FUNCTION])).rows[0];
    verify(after, "HOSTED_POST_PUSH_VERIFICATION_FAILED");
  } finally { await afterClient.end(); }
  process.stdout.write(JSON.stringify({ projectRef: REF, migration: MIGRATION, migrationCount: TARGET_COUNT,
    strictTls: true, rollbackQualification: "passed", exactDryRun: "passed", applied: true,
    modelExecutionReleaseGateChanged: false }) + "\n");
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message) ? error.message : "HOSTED_REARM_MIGRATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
