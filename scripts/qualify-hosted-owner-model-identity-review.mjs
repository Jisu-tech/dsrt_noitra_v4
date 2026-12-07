import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 178;
const BASELINE_VERSION = "20261127000015";
const VERSION = "20261127000016";
const MIGRATION = `supabase/migrations/${VERSION}_owner_authenticated_model_identity_review.sql`;
const LIST = "private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)";
const REVIEW = "private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || !connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-owner-model-identity-review-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect"; await client.connect(); connected = true;
    phase = "baseline_check";
    const baseline = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as list_missing,to_regprocedure($2) is null as review_missing`, [LIST, REVIEW]);
    const base = baseline.rows[0];
    if (base?.role !== "postgres" || Number(String(base.server_version).split(".", 1)[0]) !== 17
      || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION
      || base.list_missing !== true || base.review_missing !== true) fail("HOSTED_BASELINE_MISMATCH");

    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "migration_rollback_qualification";
    await client.query(migration);

    phase = "privilege_boundary_check";
    const privileges = await client.query(`select
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as list_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as review_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_list,
      has_function_privilege('noitra_rpc_owner',$1,'EXECUTE') as owner_list,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_review,
      has_function_privilege('postgres',$1,'EXECUTE') as postgres_list,
      has_function_privilege('postgres',$2,'EXECUTE') as postgres_review,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_list_denied,
      not has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_review_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') as direct_web_read_denied`, [LIST, REVIEW]);
    if (Object.values(privileges.rows[0] ?? {}).some((value) => value !== true)) fail("PRIVILEGE_BOUNDARY_FAILED");

    phase = "active_owner_read_check";
    const owner = await client.query(`select membership.user_id, membership.workspace_id from public.memberships membership
      join public.workspaces workspace on workspace.id=membership.workspace_id
      join auth.users account on account.id=membership.user_id
      where membership.role='owner' and membership.state='active' and workspace.state='active'
        and account.email_confirmed_at is not null order by membership.created_at limit 1`);
    if (owner.rows.length !== 1) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
    const listed = await client.query("select private.list_registry_model_identity_candidates_for_owner_v1($1::uuid,$2::uuid) as review",
      [owner.rows[0].user_id, owner.rows[0].workspace_id]);
    const review = listed.rows[0]?.review;
    if (review?.schemaVersion !== 1 || review.workspaceId !== owner.rows[0].workspace_id
      || review.status !== "pending" || review.scan?.candidateCount !== 477 || review.scan?.identityCount !== 477
      || !Array.isArray(review.entries) || review.entries.length !== 477 || review.routeAuthorityGranted !== false) {
      fail("OWNER_CANDIDATE_PROJECTION_INVALID");
    }

    phase = "nonowner_denial_check";
    let nonownerDenied = false;
    await client.query("savepoint nonowner_denial_check");
    try {
      await client.query("select private.list_registry_model_identity_candidates_for_owner_v1($1::uuid,$2::uuid)",
        ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", owner.rows[0].workspace_id]);
    } catch (error) { nonownerDenied = error instanceof Error && error.message.includes("REGISTRY_IDENTITY_REVIEW_FORBIDDEN"); }
    await client.query("rollback to savepoint nonowner_denial_check");
    if (!nonownerDenied) fail("NONOWNER_READ_NOT_DENIED");

    phase = "no_confirmation_mutation_check";
    let invalidConfirmationDenied = false;
    let invalidConfirmationError = "none";
    await client.query("savepoint no_confirmation_mutation_check");
    try {
      await client.query(`select private.review_registry_model_identity_candidates_for_owner_v1(
        $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::integer,$7::text,$8::text)`,
      [owner.rows[0].user_id, owner.rows[0].workspace_id, review.scan.syncJobId, review.scan.scanFence,
        review.scan.manifestId, review.scan.candidateCount, review.scan.candidateSetDigest, ""]);
    } catch (error) {
      const message = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : "UNKNOWN";
      const sqlCode = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "";
      invalidConfirmationError = /^[A-Z][A-Z0-9_]{0,100}$/u.test(message) ? message
        : /^permission denied for (?:function|table|relation|schema) [A-Za-z0-9_.]+$/u.test(message)
          ? message.replace(/[^A-Za-z0-9_]/gu, "_").toUpperCase()
          : /^[0-9A-Z]{5}$/u.test(sqlCode) ? sqlCode : "UNEXPECTED_ERROR";
      invalidConfirmationDenied = invalidConfirmationError === "INVALID_REQUEST";
    }
    await client.query("rollback to savepoint no_confirmation_mutation_check");
    if (!invalidConfirmationDenied) fail(`INVALID_CONFIRMATION_NOT_DENIED:${invalidConfirmationError}`);

    phase = "rollback_check";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as list_missing,to_regprocedure($2) is null as review_missing,
      (select count(*)::integer from public.registry_model_identity_reviews where sync_job_id=$3::uuid) as review_count`,
    [LIST, REVIEW, review.scan.syncJobId]);
    if (Number(after.rows[0]?.migration_count) !== BASELINE_COUNT || after.rows[0]?.latest_version !== BASELINE_VERSION
      || after.rows[0]?.list_missing !== true || after.rows[0]?.review_missing !== true || Number(after.rows[0]?.review_count) !== 0) {
      fail("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: base.server_version,
      ownerProjectionCount: review.scan.candidateCount, ownerOnlyRead: true, webOnlyFunctionBoundary: true,
      workerAndBrowserDenied: true, directWebTableReadDenied: true, unauthenticatedReviewRejected: true,
      identityReviewNotRecorded: true, transactionRolledBack: true, migrationCountUnchanged: true })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve original failure */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[A-Za-z0-9_]{1,32}$/u.test(error.code) ? error.code.toUpperCase() : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Z0-9_]{1,100})?$/u.test(error.message) ? error.message : undefined;
  const rawMessage = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
    ? error.message : "";
  const detail = /^permission denied for /u.test(rawMessage)
    ? rawMessage.replace(/[^A-Za-z0-9_. ]/gu, "").slice(0, 160).replaceAll(" ", "_").toUpperCase() : undefined;
  const where = typeof error === "object" && error !== null && "where" in error && typeof error.where === "string"
    ? error.where.replace(/[^A-Za-z0-9_ .()\n"-]/gu, "").slice(0, 220).replaceAll("\n", "_").replaceAll(" ", "_").toUpperCase() : undefined;
  process.stderr.write(`${phase}:${message ?? detail ?? code ?? "OWNER_MODEL_IDENTITY_REVIEW_QUALIFICATION_FAILED"}${where ? `:${where}` : ""}\n`);
  process.exitCode = 1;
});
