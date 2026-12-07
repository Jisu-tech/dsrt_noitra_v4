import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261207000005";
const SIGNATURE = "private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)";
const MIGRATION = "20261207000005_owner_account_model_lifecycle_authority.sql";

function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF
    || !process.env.SUPABASE_DB_ADMIN_URL || !process.env.NOITRA_DB_SSL_CA_FILE) fail("HOSTED_TARGET_CONFIRMATION_REQUIRED");
  const url = new URL(process.env.SUPABASE_DB_ADMIN_URL);
  const username = decodeURIComponent(url.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432")) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { databaseUrl: process.env.SUPABASE_DB_ADMIN_URL, caFile: process.env.NOITRA_DB_SSL_CA_FILE };
}

function body(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) fail("MIGRATION_BOUNDARY_INVALID");
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

const { databaseUrl, caFile } = target();
const ca = await readFile(caFile, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
const migration = body(await readFile(resolve("supabase/migrations", MIGRATION), "utf8"));
const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 30_000, keepAlive: true,
  application_name: "noitra-owner-account-model-lifecycle-qualification" });
let connected = false;
let transactionOpen = false;
let stage = "connect";
try {
  await client.connect(); connected = true;
  const before = await client.query(`select current_database() as database_name,current_user as database_role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    to_regprocedure($1) is not null as function_present`, [SIGNATURE]);
  const state = before.rows[0];
  if (state.database_name !== "postgres" || state.database_role !== "postgres"
    || Number(String(state.server_version).split(".", 1)[0]) !== 17
    || Number(state.migration_count) !== 269 || state.latest_version !== "20261207000004"
    || state.function_present !== true) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

  stage = "begin_rollback_qualification";
  await client.query("begin"); transactionOpen = true;
  await client.query("set transaction isolation level serializable");
  await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; set local idle_in_transaction_session_timeout='120s'");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:owner-account-model-lifecycle:qualify',0))");
  stage = "apply_migration_in_rollback_transaction";
  await client.query(migration);

  stage = "verify_owner_and_grants";
  const authority = await client.query(`select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_ok,
      has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_ok,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      position('BYOK_EXACT_MODEL_OWNER_REQUEST_REQUIRED' in pg_catalog.pg_get_functiondef(p.oid))>0 as exact_owner_request,
      position('BYOK_SELECTED_MODEL_LIFECYCLE_NOT_ACTIVE' in pg_catalog.pg_get_functiondef(p.oid))>0 as active_model_required,
      position('OWNER_ROUTE_REVIEW_REQUIRED' in pg_catalog.pg_get_functiondef(p.oid))>0 as candidate_only_route,
      position('join public.registry_scan_completions c on c.sync_job_id=sp.sync_job_id' in pg_catalog.pg_get_functiondef(p.oid))>0 as cross_scan_receipts,
      position('account_model.lifecycle=''active''' in pg_catalog.pg_get_functiondef(p.oid))>0 as account_model_active_required,
      position('published' in pg_catalog.pg_get_functiondef(p.oid))>0 as non_publishing_receipt
    from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)`, [SIGNATURE]);
  if (!authority.rows[0] || Object.values(authority.rows[0]).some((value) => value !== true)) {
    fail("HOSTED_MIGRATION_AUTHORITY_POSTCHECK_FAILED");
  }
  stage = "exercise_invalid_input_boundary";
  await client.query("set local role noitra_rpc_owner");
  let invalidInputRejected = false;
  try {
    await client.query(`select ${SIGNATURE.slice(0, SIGNATURE.indexOf("("))}($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::bytea,$8::jsonb,$9::text,$10::text)`,
      [null, null, null, null, null, null, null, null, null, null]);
  } catch (error) {
    if (error?.message !== "INVALID_REGISTRY_PARTITION_IMPORT") throw error;
    invalidInputRejected = true;
  }
  if (!invalidInputRejected) fail("INVALID_IMPORT_INPUT_NOT_REJECTED");
  stage = "rollback_and_verify_ledger";
  await client.query("rollback"); transactionOpen = false;
  const after = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    to_regprocedure($1) is not null as function_present`, [SIGNATURE]);
  if (Number(after.rows[0]?.migration_count) !== 269 || after.rows[0]?.latest_version !== "20261207000004"
    || after.rows[0]?.function_present !== true) {
    fail(`HOSTED_ROLLBACK_STATE_MISMATCH_${Number(after.rows[0]?.migration_count)}_${after.rows[0]?.latest_version}_${String(after.rows[0]?.function_present)}`);
  }
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, strictTls: true,
    functionOwner: "noitra_rpc_owner", operatorOnly: true, exactOwnerRequestRequired: true,
    selectedLifecycleRequired: "active", routeAuthority: "not granted", crossScanEvidenceBound: true, accountModelAvailabilityOverridesUnknownPublicLifecycle: true, transaction: "rolled_back",
    hostedLedgerUnchanged: true })}\n`);
} catch (error) {
  if (transactionOpen) await client.query("rollback").catch(() => undefined);
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : typeof error === "object" && error && "code" in error && /^[0-9A-Z]{5}$/u.test(error.code)
      ? error.code : "HOSTED_OWNER_MODEL_LIFECYCLE_QUALIFICATION_FAILED";
  const detail = error instanceof Error ? error.message.replace(/[^A-Za-z0-9_. -]/gu, "").slice(0, 180) : "";
  process.stderr.write(`${code}:${stage}${detail ? `:${detail}` : ""}\n`);
  process.exitCode = 1;
} finally {
  if (connected) await client.end().catch(() => undefined);
}
