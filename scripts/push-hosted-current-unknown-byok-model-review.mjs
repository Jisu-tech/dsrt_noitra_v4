import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261207000001";
const NAME = "allow_current_unknown_byok_models_for_review";
const MIGRATION = `supabase/migrations/${VERSION}_${NAME}.sql`;
const RPC = "private.request_byok_model_route_review_v1(uuid,uuid,uuid,text)";
const WORKSPACE = "b89a870c-1aab-4670-8060-e24fdf06c923";
const MODEL = "openai/gpt-oss-20b";
let stage = "target_validation";

function fail(code) { throw new Error(code); }
function getTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432")) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}

function migrationBody(source) {
  const sql = source.replace(/^\uFEFF/u, "").split(/\r?\n/u)
    .filter((line) => !line.trim().startsWith("--")).join("\n").trim();
  if (!/^begin;[\s\S]*commit;$/iu.test(sql)) fail("MIGRATION_TRANSACTION_INVALID");
  const body = sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
  if (!body.includes("create or replace function private.request_byok_model_route_review_v1")) {
    fail("MIGRATION_SOURCE_INVALID");
  }
  return body;
}

async function connect(urlText, ca, label) {
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: label });
  await client.connect();
  return client;
}

async function getBaseline(client) {
  const result = await client.query(`select current_database() as database_name,current_user as database_role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    exists(select 1 from supabase_migrations.schema_migrations where version=$1) as migration_applied,
    to_regprocedure($2) is not null as function_present,
    case when to_regprocedure($2) is null then '' else pg_catalog.pg_get_functiondef($2::regprocedure) end as function_definition`,
  [VERSION, RPC]);
  return result.rows[0];
}

function assertBase(row) {
  if (row.database_name !== "postgres" || row.database_role !== "postgres"
    || Number(String(row.server_version).split(".", 1)[0]) !== 17) fail("HOSTED_DATABASE_TARGET_INVALID");
}

async function qualifyInRollback(client, body) {
  stage = "rollback_qualification_preflight";
  const owner = await client.query(`select membership.user_id as actor_id,membership.workspace_id,
      handle.id as credential_handle_id,handle.epoch,
      model.lifecycle,model.observed_at,
      handle.provider_verified_at,
      exists(select 1 from private.byok_route_approval_requests request where request.workspace_id=membership.workspace_id
        and request.credential_handle_id=handle.id and request.credential_epoch=handle.epoch and request.model_id=$2) as already_requested
    from public.memberships membership
    join public.credential_handles handle on handle.workspace_id=membership.workspace_id and handle.owner_id=membership.user_id
      and handle.provider_id='openrouter' and handle.state='active' and handle.provider_verified_at is not null
    join private.byok_credential_models model on model.workspace_id=handle.workspace_id
      and model.credential_handle_id=handle.id and model.model_id=$2
    where membership.workspace_id=$1::uuid and membership.role='owner' and membership.state='active'
    order by handle.provider_verified_at desc limit 1`, [WORKSPACE, MODEL]);
  const row = owner.rows[0];
  if (!row || !["active", "unknown"].includes(row.lifecycle)
    || Date.now() - new Date(row.observed_at).valueOf() > 7 * 24 * 60 * 60 * 1000
    || Date.now() - new Date(row.provider_verified_at).valueOf() > 7 * 24 * 60 * 60 * 1000) {
    fail("CURRENT_OPENROUTER_MODEL_SNAPSHOT_NOT_FOUND");
  }
  if (row.already_requested) fail("OPENROUTER_REVIEW_REQUEST_ALREADY_EXISTS");

  await client.query("begin");
  try {
    stage = "rollback_qualification_migration";
    await client.query("set local lock_timeout='5s'");
    await client.query("set local statement_timeout='30s'");
    await client.query(body);
    stage = "rollback_qualification_rpc";
    const receiptResult = await client.query(`select private.request_byok_model_route_review_v1($1::uuid,$2::uuid,$3::uuid,$4::text) as receipt`,
      [row.actor_id, row.workspace_id, row.credential_handle_id, MODEL]);
    const receipt = receiptResult.rows[0]?.receipt;
    if (!receipt || receipt.status !== "review_pending" || receipt.modelId !== MODEL
      || receipt.workspaceId !== row.workspace_id || receipt.credentialHandleId !== row.credential_handle_id) {
      fail("ROLLBACK_QUALIFICATION_RECEIPT_INVALID");
    }
    await client.query("rollback");
    stage = "rollback_qualification_postcheck";
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
  const persisted = await client.query(`select count(*)::integer as request_count from private.byok_route_approval_requests
    where workspace_id=$1::uuid and credential_handle_id=$2::uuid and model_id=$3`,
    [row.workspace_id, row.credential_handle_id, MODEL]);
  if (Number(persisted.rows[0]?.request_count) !== 0) fail("ROLLBACK_QUALIFICATION_PERSISTED_REQUEST");
  return { accountModelLifecycle: row.lifecycle, exactProviderCatalogMatch: true, requestAcceptedInRollback: true,
    routeStatus: "review_pending", routeAuthorityGranted: false, providerEgress: false, rolledBackWithoutPersisting: true };
}

async function main() {
  const { urlText, caFile } = getTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const body = migrationBody(await readFile(resolve(MIGRATION), "utf8"));
  stage = "hosted_connection";
  const client = await connect(urlText, ca, "noitra-current-unknown-byok-model-review-migration");
  let transactionOpen = false;
  try {
    let baseline = await getBaseline(client);
    stage = "hosted_baseline_check";
    assertBase(baseline);
    if (baseline.migration_applied === true) {
      if (!baseline.function_definition.includes("model.lifecycle in ('active','unknown')")
        || !baseline.function_definition.includes("model.observed_at >= clock_timestamp()-interval '7 days'")) {
        fail("HOSTED_MIGRATION_FUNCTION_INVALID");
      }
      process.stdout.write(`${JSON.stringify({ projectRef: REF, migrationApplied: true,
        modelExecutionReleaseGateChanged: false, routeAuthorityGranted: false })}\n`);
      return;
    }
    if (Number(baseline.migration_count) !== 265 || baseline.latest_version !== "20261206000010"
      || !baseline.function_present) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

    const qualification = await qualifyInRollback(client, body);
    stage = "hosted_post_qualification_baseline";
    baseline = await getBaseline(client);
    if (Number(baseline.migration_count) !== 265 || baseline.latest_version !== "20261206000010"
      || baseline.migration_applied) fail("HOSTED_BASELINE_CHANGED_AFTER_QUALIFICATION");

    await client.query("begin"); transactionOpen = true;
    stage = "hosted_migration_commit";
    await client.query("set local lock_timeout='5s'");
    await client.query("set local statement_timeout='30s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:current-unknown-byok-review',0))");
    await client.query(body);
    await client.query("reset role");
    const after = await client.query(`select pg_catalog.pg_get_userbyid(proc.proowner) as function_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_allowed,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as browser_denied,
      position('model.lifecycle in (' || quote_literal('active') || ',' || quote_literal('unknown') || ')' in pg_catalog.pg_get_functiondef($1::regprocedure)) > 0 as unknown_lifecycle_supported
      from pg_catalog.pg_proc proc where proc.oid=$1::regprocedure`, [RPC]);
    const checks = after.rows[0];
    stage = "hosted_migration_acl_check";
    if (checks.function_owner !== "noitra_rpc_owner" || !checks.web_allowed || !checks.worker_denied
      || !checks.browser_denied || !checks.unknown_lifecycle_supported) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    await client.query(`insert into supabase_migrations.schema_migrations(version,statements,name) values($1,null,$2)`, [VERSION, NAME]);
    await client.query("commit"); transactionOpen = false;

    stage = "hosted_migration_postcheck";
    const verified = await getBaseline(client);
    if (verified.migration_applied !== true || Number(verified.migration_count) !== 266 || verified.latest_version !== VERSION) {
      fail("HOSTED_MIGRATION_LEDGER_POSTCHECK_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migrationApplied: true, serverVersion: verified.server_version,
      rollbackQualification: qualification, modelExecutionReleaseGateChanged: false, routeAuthorityGranted: false })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

await main().catch((error) => {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : "HOSTED_MIGRATION_FAILED";
  const sqlState = typeof error?.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? `SQLSTATE_${error.code}` : "";
  process.stderr.write(`${stage}:${code}${sqlState ? `:${sqlState}` : ""}\n`);
  process.exitCode = 1;
});
