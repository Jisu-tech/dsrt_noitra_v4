import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASE = { count: 261, version: "20261206000006" };
const TARGET = { count: 263, version: "20261206000008" };
const MIGRATIONS = [
  "20261206000007_verifier_scoped_context_fragment_read.sql",
  "20261206000008_groq_owner_model_identity_review.sql",
];
const LIST_FN = "private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)";
const FULL_REVIEW_FN = "private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)";
const SELECTED_REVIEW_FN = "private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)";
const SUPABASE_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let stage = "configuration";
let rollbackPreflightPassed = false;
let dryRunPassed = false;
let pushAttempted = false;

function fail(code) { throw new Error(code); }
function configuration() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") fail("DATABASE_URL_INVALID");
  if (url.pathname !== "/postgres" || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}` || url.port !== "5432") fail("DATABASE_TARGET_INVALID");
  return { connectionString, caFile };
}
function migrationBody(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;") fail(`MIGRATION_BOUNDARY_INVALID:${name}`);
  if (lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) fail(`MIGRATION_NESTED_BOUNDARY:${name}`);
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}
function cli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const found = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])].sort();
  if (JSON.stringify(found) !== JSON.stringify([...MIGRATIONS].sort())) fail("UNEXPECTED_PENDING_MIGRATION_SET");
}
function assertTrue(row, code) { if (!row || Object.values(row).some((value) => value !== true)) fail(code); }
function queryState(client) {
  return client.query(`select current_database() as db, current_user as role, current_setting('server_version') as version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as head`);
}
async function readHostedState(connectionString, ca) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-identity-migration-state" });
  try {
    await client.connect();
    const row = (await queryState(client)).rows[0];
    if (!row || row.db !== "postgres" || row.role !== "postgres") fail("HOSTED_DATABASE_IDENTITY_MISMATCH");
    return { count: Number(row.count), head: row.head };
  } finally { await client.end(); }
}

async function main() {
  const { connectionString, caFile } = configuration();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_INVALID");
  const sources = await Promise.all(MIGRATIONS.map((name) => readFile(resolve("supabase/migrations", name), "utf8")));
  const bodies = sources.map((source, index) => migrationBody(source, MIGRATIONS[index]));
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-identity-review-migration" });
  let connected = false;
  let inTransaction = false;
  try {
    stage = "connect";
    await client.connect(); connected = true;
    stage = "verify-baseline";
    const baseline = (await queryState(client)).rows[0];
    if (baseline.db !== "postgres" || baseline.role !== "postgres" || !baseline.version.startsWith("17.")) fail("HOSTED_DATABASE_IDENTITY_MISMATCH");
    const alreadyApplied = Number(baseline.count) === TARGET.count && baseline.head === TARGET.version;
    if (!alreadyApplied && (Number(baseline.count) !== BASE.count || baseline.head !== BASE.version)) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

    if (!alreadyApplied) {
      const previous = (await client.query(`select pg_get_functiondef($1::regprocedure) as list_def,
        pg_get_functiondef($2::regprocedure) as bulk_def, pg_get_functiondef($3::regprocedure) as selected_def`,
      [LIST_FN, FULL_REVIEW_FN, SELECTED_REVIEW_FN])).rows[0];
      stage = "rollback-preflight";
      await client.query("begin"); inTransaction = true;
      await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
      await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:migrations:verifier-and-groq-identity-review',0))");
      for (const body of bodies) await client.query(body);
      const checks = (await client.query(`select
      to_regprocedure('private.read_evaluation_context_pack_v1(uuid,uuid,uuid)') is not null as verifier_pack_rpc,
      to_regprocedure('private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)') is not null as fragment_rpc,
      pg_get_userbyid((select proowner from pg_proc where oid='private.read_evaluation_context_pack_v1(uuid,uuid,uuid)'::regprocedure))='noitra_rpc_owner' as verifier_pack_owner,
      has_function_privilege('noitra_verifier','private.read_evaluation_context_pack_v1(uuid,uuid,uuid)','EXECUTE') as verifier_pack_execute,
      has_function_privilege('noitra_verifier','private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)','EXECUTE') as verifier_fragment_execute,
      not has_table_privilege('noitra_web','private.context_packs','SELECT') as web_context_denied,
      position('groq.public-models' in pg_get_functiondef($1::regprocedure))>0 as groq_identity_list,
      position('groq.public-models' in pg_get_functiondef($2::regprocedure))>0 as groq_full_review,
      position('groq.public-models.html.v1' in pg_get_functiondef($3::regprocedure))>0 as groq_selected_review,
      position('openrouter.public-models' in pg_get_functiondef($1::regprocedure))>0 as openrouter_retained,
      position('v_candidate.parser_revision <> v_scan.response_schema_revision' in pg_get_functiondef($3::regprocedure))>0 as parser_bound_to_manifest,
      position($4::text in pg_get_functiondef($3::regprocedure))>0 as no_route_authority_false,
      pg_get_userbyid((select proowner from pg_proc where oid=$3::regprocedure))='noitra_rpc_owner' as identity_rpc_owner,
      has_function_privilege('noitra_web',$3::regprocedure,'EXECUTE') as web_identity_execute,
      not has_function_privilege('noitra_worker',$3::regprocedure,'EXECUTE') as worker_identity_denied,
      not has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') as web_candidates_denied`,
      [LIST_FN, FULL_REVIEW_FN, SELECTED_REVIEW_FN, "'routeAuthorityGranted', false"])).rows[0];
      assertTrue(checks, "HOSTED_ROLLBACK_QUALIFICATION_FAILED");
      await client.query("rollback"); inTransaction = false;
      const restored = (await client.query(`select pg_get_functiondef($1::regprocedure)=$2 as list_restored,
        pg_get_functiondef($3::regprocedure)=$4 as bulk_restored,
        pg_get_functiondef($5::regprocedure)=$6 as selected_restored`,
      [LIST_FN, previous.list_def, FULL_REVIEW_FN, previous.bulk_def, SELECTED_REVIEW_FN, previous.selected_def])).rows[0];
      assertTrue(restored, "HOSTED_ROLLBACK_NOT_VERIFIED");
      const afterPreflight = (await queryState(client)).rows[0];
      if (Number(afterPreflight.count) !== BASE.count || afterPreflight.head !== BASE.version) fail("HOSTED_PREFLIGHT_CHANGED_MIGRATION_LEDGER");
      rollbackPreflightPassed = true;
    }
  } finally {
    if (inTransaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }

  const afterPreflight = await readHostedState(connectionString, ca);
  if (afterPreflight.count === TARGET.count && afterPreflight.head === TARGET.version) {
    stage = "resume-postcheck";
  } else {
    if (afterPreflight.count !== BASE.count || afterPreflight.head !== BASE.version) fail("HOSTED_PRE_PUSH_BASELINE_MISMATCH");
    stage = "dry-run";
    cli(["db", "push", "--dry-run"], connectionString);
    dryRunPassed = true;
    stage = "apply-migrations";
    pushAttempted = true;
    cli(["db", "push"], connectionString);
  }

  stage = "postcheck";
  const post = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-identity-review-migration-postcheck" });
  try {
    await post.connect();
    const state = (await queryState(post)).rows[0];
    if (state.db !== "postgres" || state.role !== "postgres" || Number(state.count) !== TARGET.count || state.head !== TARGET.version) fail("HOSTED_POST_MIGRATION_HEAD_MISMATCH");
    const checks = (await post.query(`select
      position('groq.public-models' in pg_get_functiondef($1::regprocedure))>0 as groq_identity_list,
      position('groq.public-models' in pg_get_functiondef($2::regprocedure))>0 as groq_full_review,
      position('groq.public-models.html.v1' in pg_get_functiondef($3::regprocedure))>0 as groq_selected_review,
      position($4::text in pg_get_functiondef($3::regprocedure))>0 as route_authority_false_only,
      pg_get_userbyid((select proowner from pg_proc where oid=$3::regprocedure))='noitra_rpc_owner' as rpc_owner,
      has_function_privilege('noitra_web',$3::regprocedure,'EXECUTE') as web_execute,
      not has_function_privilege('noitra_worker',$3::regprocedure,'EXECUTE') as worker_denied,
      not has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') as no_direct_table_read`,
    [LIST_FN, FULL_REVIEW_FN, SELECTED_REVIEW_FN, "'routeAuthorityGranted', false"])).rows[0];
    assertTrue(checks, "HOSTED_POST_MIGRATION_VERIFICATION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migrations: MIGRATIONS,
      hostedLedger: `${TARGET.count}/${TARGET.version}`, strictTls: true,
      rollbackPreflight: rollbackPreflightPassed ? "passed" : "not_needed_already_applied",
      exactDryRun: dryRunPassed ? "passed" : "not_needed_already_applied",
      migrationsPreviouslyApplied: !pushAttempted, ownerIdentityReviewOnly: true, routeAuthorityGranted: false })}\n`);
  } finally { await post.end(); }
}

main().catch((error) => {
  const errorCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/u.test(error.code) ? error.code : "UNCLASSIFIED";
  const safeMessage = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message) ? error.message : "FAILED";
  process.stderr.write(`HOSTED_GROQ_IDENTITY_REVIEW:${stage}:${safeMessage}:${errorCode}\n`);
  process.exitCode = 1;
});
