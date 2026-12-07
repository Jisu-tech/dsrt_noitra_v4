import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASE_VERSION = "20261130000005";
const BASE_COUNT = 210;
const TARGET_VERSION = "20261130000006";
const TARGET_COUNT = 211;
const MIGRATION = "20261130000006_owner_model_identity_manifest_scope.sql";
const LIST_FN = "private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)";
const REVIEW_FN = "private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)";
const SUPABASE_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
function fail(code) { throw new Error(code); }

function configuration() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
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

function allTrue(row, code) { if (!row || Object.values(row).some((value) => value !== true)) fail(code); }

async function main() {
  const config = configuration();
  const ca = await readFile(config.caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_INVALID");
  const migration = (await readFile(resolve("supabase/migrations", MIGRATION), "utf8")).trim();
  const withoutComments = migration.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
  if (!withoutComments.toLowerCase().startsWith("begin;") || !withoutComments.toLowerCase().endsWith("commit;")) fail("MIGRATION_BOUNDARY_INVALID");
  const body = withoutComments.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");

  const client = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-owner-identity-review-capacity-qualification" });
  let connected = false;
  let inTransaction = false;
  try {
    await client.connect(); connected = true;
    const baseline = (await client.query(`select current_database()='postgres' as db_ok,
      current_user='postgres' as role_ok, current_setting('server_version') like '17.%' as version_ok,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok,
      pg_catalog.to_regprocedure($3) is not null as list_exists,
      pg_catalog.to_regprocedure($4) is not null as review_exists`, [BASE_COUNT, BASE_VERSION, LIST_FN, REVIEW_FN])).rows[0];
    allTrue(baseline, "HOSTED_BASELINE_MISMATCH");
    const previous = (await client.query(`select
      pg_catalog.pg_get_functiondef($1::regprocedure) as list_def,
      pg_catalog.pg_get_functiondef($2::regprocedure) as review_def`, [LIST_FN, REVIEW_FN])).rows[0];

    await client.query("begin"); inTransaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; select pg_catalog.pg_advisory_xact_lock(hashtextextended('noitra:qualification:owner-identity-review-capacity',0))");
    await client.query(body);
    const qualified = (await client.query(`select
      position('v_candidate_count > 10000' in pg_catalog.pg_get_functiondef($1::regprocedure))>0 as list_capacity,
      position('not between 1 and 10000' in pg_catalog.pg_get_functiondef($2::regprocedure))>0 as submit_capacity,
      position('openrouter.public-models' in pg_catalog.pg_get_functiondef($1::regprocedure))>0 as model_manifest_scope,
      position('routeAuthorityGranted' in pg_catalog.pg_get_functiondef($1::regprocedure))>0 as identity_only_response,
      pg_catalog.pg_get_userbyid(p1.proowner)='noitra_rpc_owner' as list_owner,
      pg_catalog.pg_get_userbyid(p2.proowner)='noitra_rpc_owner' as review_owner,
      pg_catalog.has_function_privilege('noitra_web',p1.oid,'EXECUTE') as web_list,
      pg_catalog.has_function_privilege('noitra_web',p2.oid,'EXECUTE') as web_review,
      not pg_catalog.has_function_privilege('noitra_worker',p1.oid,'EXECUTE') as worker_denied,
      not pg_catalog.has_function_privilege('noitra_worker',p2.oid,'EXECUTE') as worker_review_denied
      from pg_catalog.pg_proc p1 cross join pg_catalog.pg_proc p2
      where p1.oid=$1::regprocedure and p2.oid=$2::regprocedure`, [LIST_FN, REVIEW_FN])).rows[0];
    allTrue(qualified, "MIGRATION_QUALIFICATION_FAILED");
    await client.query("rollback"); inTransaction = false;
    const after = (await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok,
      pg_catalog.pg_get_functiondef($3::regprocedure)=$4 as list_restored,
      pg_catalog.pg_get_functiondef($5::regprocedure)=$6 as review_restored`,
      [BASE_COUNT, BASE_VERSION, LIST_FN, previous.list_def, REVIEW_FN, previous.review_def])).rows[0];
    allTrue(after, "ROLLBACK_VERIFICATION_FAILED");
  } finally {
    if (inTransaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }

  const preClient = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-owner-identity-review-capacity-pre-push" });
  try {
    await preClient.connect();
    const before = (await preClient.query(`select current_user='postgres' as admin_ok,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok`,
      [BASE_COUNT, BASE_VERSION])).rows[0];
    allTrue(before, "HOSTED_PRE_PUSH_BASELINE_MISMATCH");
  } finally { await preClient.end(); }

  cli(["db", "push", "--dry-run"], config.connectionString);
  cli(["db", "push"], config.connectionString);

  const postClient = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-owner-identity-review-capacity-post-push" });
  try {
    await postClient.connect();
    const after = (await postClient.query(`select current_user='postgres' as admin_ok,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as latest_ok,
      position('v_candidate_count > 10000' in pg_catalog.pg_get_functiondef($3::regprocedure))>0 as list_capacity,
      position('not between 1 and 10000' in pg_catalog.pg_get_functiondef($4::regprocedure))>0 as submit_capacity,
      position('openrouter.public-models' in pg_catalog.pg_get_functiondef($3::regprocedure))>0 as model_manifest_scope,
      pg_catalog.pg_get_userbyid(p1.proowner)='noitra_rpc_owner' as list_owner,
      pg_catalog.pg_get_userbyid(p2.proowner)='noitra_rpc_owner' as review_owner,
      pg_catalog.has_function_privilege('noitra_web',p1.oid,'EXECUTE') as web_list,
      pg_catalog.has_function_privilege('noitra_web',p2.oid,'EXECUTE') as web_review,
      not pg_catalog.has_function_privilege('noitra_worker',p1.oid,'EXECUTE') as worker_denied,
      not pg_catalog.has_function_privilege('noitra_worker',p2.oid,'EXECUTE') as worker_review_denied
      from pg_catalog.pg_proc p1 cross join pg_catalog.pg_proc p2
      where p1.oid=$3::regprocedure and p2.oid=$4::regprocedure`,
      [TARGET_COUNT, TARGET_VERSION, LIST_FN, REVIEW_FN])).rows[0];
    allTrue(after, "HOSTED_POST_PUSH_VERIFICATION_FAILED");
    process.stdout.write(JSON.stringify({ projectRef: REF, migration: MIGRATION, migrationCount: TARGET_COUNT,
      strictTls: true, rollbackQualification: "passed", exactDryRun: "passed", applied: true,
      candidateLimit: 10000, routeAuthorityGranted: false }) + "\n");
  } finally { await postClient.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message) ? error.message : "HOSTED_IDENTITY_CAPACITY_MIGRATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
