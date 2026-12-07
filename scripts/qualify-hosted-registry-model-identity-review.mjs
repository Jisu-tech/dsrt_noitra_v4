import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 174;
const BASELINE_VERSION = "20261127000011";
const VERSION = "20261127000012";
const MIGRATION = `supabase/migrations/${VERSION}_registry_model_identity_review.sql`;
const REVIEW_DIR = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\review";
const DIGEST = /^[0-9a-f]{64}$/u;
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432"))) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}

async function main() {
  const { urlText, caFile } = target();
  phase = "certificate_load";
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  if (migration === "") fail("MIGRATION_FILE_EMPTY");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-model-identity-review-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect";
    await client.connect(); connected = true;
    phase = "baseline_check";
    const before = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select count(*)::integer from public.provider_model_identities) as identity_count`);
    const baseline = before.rows[0];
    const tableCheck = await client.query("select to_regclass('public.registry_model_identity_reviews') is null as review_table_absent");
    if (baseline?.db !== "postgres" || baseline.role !== "postgres"
      || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest_version !== BASELINE_VERSION
      || Number(baseline.identity_count) !== 0 || tableCheck.rows[0]?.review_table_absent !== true) fail("HOSTED_BASELINE_MISMATCH");
    phase = "capture_and_review_report_check";
    const completion = await client.query(`select c.sync_job_id,c.scan_fence,c.provider_id,m.id as manifest_id,
      count(ic.id)::integer as candidate_count,
      coalesce(sum(jsonb_array_length(ic.candidate->'evidence')),0)::integer as evidence_count,
      encode(extensions.digest(convert_to(coalesce(string_agg(ic.candidate_digest,E'\n' order by ic.model_id),''),'UTF8'),'sha256'),'hex') as candidate_set_digest,
      (select u.id from auth.users u order by u.created_at,u.id limit 1) as reviewer_id
      from public.registry_scan_completions c
      join public.registry_providers p on p.id=c.provider_id and p.provider_key='openrouter'
      join public.registry_source_manifests m on m.id=any(c.manifest_ids) and m.provider_id=c.provider_id
        and m.source_key='openrouter.public-models' and m.approval_state='approved' and m.credential_role is null
      join public.registry_model_inventory_candidates ic on ic.sync_job_id=c.sync_job_id
        and ic.scan_fence=c.scan_fence and ic.provider_id=c.provider_id and ic.source_manifest_id=m.id
      group by c.sync_job_id,c.scan_fence,c.completed_at,m.id
      order by c.completed_at desc limit 1`);
    if (completion.rows.length !== 1 || Number(completion.rows[0].candidate_count) < 1
      || Number(completion.rows[0].evidence_count) < Number(completion.rows[0].candidate_count)
      || !DIGEST.test(completion.rows[0].candidate_set_digest) || !completion.rows[0].reviewer_id) fail("QUALIFICATION_SOURCE_UNAVAILABLE");
    const scan = completion.rows[0];
    const reviewBytes = await readFile(join(REVIEW_DIR, `openrouter-inventory-${scan.sync_job_id}-v2.json`));
    let reviewReport;
    try { reviewReport = JSON.parse(reviewBytes.toString("utf8")); } catch { fail("QUALIFICATION_REVIEW_REPORT_INVALID"); }
    if (reviewReport?.capture?.syncJobId !== scan.sync_job_id
      || reviewReport?.capture?.scanFence !== String(scan.scan_fence)
      || reviewReport?.source?.manifestId !== scan.manifest_id
      || reviewReport?.inventory?.count !== scan.candidate_count
      || reviewReport?.inventory?.orderedCandidateSetDigest !== scan.candidate_set_digest) {
      fail("QUALIFICATION_REVIEW_REPORT_DIGEST_MISMATCH");
    }

    await client.query("begin"); transactionOpen = true;
    phase = "migration_transaction";
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='75s'");
    await client.query(migration);
    await client.query("reset role");

    phase = "privilege_check";
    const installed = await client.query(`select
      to_regprocedure('private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)') is not null as rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner'
        from pg_catalog.pg_proc p where p.oid=to_regprocedure('private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)')) as owner_is_rpc_owner,
      has_function_privilege('noitra_registry_operator','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as operator_exec,
      has_function_privilege('postgres','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as postgres_exec,
      not has_function_privilege('noitra_web','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as worker_denied,
      not has_function_privilege('noitra_registry_scanner','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as scanner_denied,
      not has_function_privilege('noitra_registry_publisher','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as publisher_denied,
      not has_function_privilege('authenticated','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as auth_denied,
      not has_function_privilege('anon','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as anon_denied,
      not has_function_privilege('public','private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)','EXECUTE') as public_denied,
      (select attnotnull=false from pg_catalog.pg_attribute where attrelid='public.provider_model_identities'::regclass and attname='family_id') as family_optional,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_model_identity_reviews'::regclass) as review_rls,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_model_identity_evidence'::regclass) as evidence_rls,
      has_table_privilege('noitra_rpc_owner','public.registry_model_identity_reviews','INSERT') as owner_review_insert,
      has_table_privilege('noitra_rpc_owner','public.registry_model_identity_evidence','INSERT') as owner_evidence_insert,
      not has_table_privilege('noitra_web','public.registry_model_identity_reviews','INSERT') as web_review_insert_denied,
      not has_table_privilege('noitra_worker','public.registry_model_identity_evidence','INSERT') as worker_evidence_insert_denied,
      not has_table_privilege('authenticated','public.registry_model_identity_reviews','SELECT') as auth_review_read_denied,
      not has_table_privilege('anon','public.registry_model_identity_evidence','SELECT') as anon_evidence_read_denied`);
    if (Object.values(installed.rows[0] ?? {}).some((value) => value !== true)) fail("MIGRATION_PRIVILEGE_POSTCONDITION_FAILED");

    phase = "review_create_and_replay";
    const evidenceDigest = createHash("sha256").update(reviewBytes).digest("hex");
    const reviewed = await client.query(`select private.review_registry_model_identity_candidates_v1(
      $1::uuid,$2::bigint,$3::uuid,$4::integer,$5::text,$6::text,$7::uuid,$8::text) as receipt`,
    [scan.sync_job_id, scan.scan_fence, scan.manifest_id, scan.candidate_count, scan.candidate_set_digest,
      evidenceDigest, scan.reviewer_id, "ROLLBACK_QUALIFICATION"]);
    const receipt = reviewed.rows[0]?.receipt;
    if (!receipt || receipt.candidateCount !== scan.candidate_count || receipt.identityCount !== scan.candidate_count
      || receipt.candidateSetDigest !== scan.candidate_set_digest || receipt.replayed !== false
      || !DIGEST.test(receipt.decisionDigest)) fail("IDENTITY_REVIEW_QUALIFICATION_FAILED");

    const replay = await client.query(`select private.review_registry_model_identity_candidates_v1(
      $1::uuid,$2::bigint,$3::uuid,$4::integer,$5::text,$6::text,$7::uuid,$8::text) as receipt`,
    [scan.sync_job_id, scan.scan_fence, scan.manifest_id, scan.candidate_count, scan.candidate_set_digest,
      evidenceDigest, scan.reviewer_id, "ROLLBACK_QUALIFICATION"]);
    if (replay.rows[0]?.receipt?.replayed !== true) fail("IDENTITY_REVIEW_REPLAY_QUALIFICATION_FAILED");

    await client.query("savepoint review_conflict");
    let conflictRejected = false;
    try {
      await client.query(`select private.review_registry_model_identity_candidates_v1(
        $1::uuid,$2::bigint,$3::uuid,$4::integer,$5::text,$6::text,$7::uuid,$8::text)`,
      [scan.sync_job_id, scan.scan_fence, scan.manifest_id, scan.candidate_count, scan.candidate_set_digest,
        evidenceDigest, scan.reviewer_id, "CHANGED_REASON"]);
    } catch (error) { conflictRejected = error?.code === "P0001" && error?.message === "REGISTRY_IDENTITY_REVIEW_CONFLICT"; }
    await client.query("rollback to savepoint review_conflict");
    await client.query("release savepoint review_conflict");
    if (!conflictRejected) fail("IDENTITY_REVIEW_CONFLICT_NOT_REJECTED");

    phase = "review_write_verification";
    const written = await client.query(`select
      (select count(*)::integer from public.provider_model_identities i where i.provider_id=$1::uuid
       and i.provider_model_id in (select c.model_id from public.registry_model_inventory_candidates c
        where c.sync_job_id=$2::uuid and c.scan_fence=$3::bigint and c.source_manifest_id=$4::uuid)) as identities,
      (select count(*)::integer from public.registry_model_identity_evidence e
       join public.registry_model_inventory_candidates c on c.id=e.candidate_id
       where c.sync_job_id=$2::uuid and c.scan_fence=$3::bigint and c.source_manifest_id=$4::uuid) as evidence,
      (select count(*)::integer from public.registry_model_identity_reviews r
       where r.sync_job_id=$2::uuid and r.scan_fence=$3::bigint and r.source_manifest_id=$4::uuid) as reviews,
      (select count(*)::integer from public.deployment_revisions d where d.registry_provider_id=$1::uuid) as deployments`,
    [scan.provider_id, scan.sync_job_id, scan.scan_fence, scan.manifest_id]);
    const effects = written.rows[0];
    if (effects.identities !== scan.candidate_count || effects.evidence !== scan.evidence_count
      || effects.reviews !== 1) fail("IDENTITY_REVIEW_WRITE_QUALIFICATION_FAILED");

    phase = "rollback_check";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select count(*)::integer from public.provider_model_identities) as identity_count,
      to_regclass('public.registry_model_identity_reviews') is null as review_table_absent`);
    if (Number(after.rows[0].migration_count) !== BASELINE_COUNT || after.rows[0].latest_version !== BASELINE_VERSION
      || Number(after.rows[0].identity_count) !== Number(baseline.identity_count)
      || after.rows[0].review_table_absent !== true) fail("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: baseline.server_version,
      baselineMigrationCount: Number(baseline.migration_count), qualifiedCandidateCount: scan.candidate_count,
      qualifiedIdentityCount: effects.identities, exactCandidateDigest: scan.candidate_set_digest,
      explicitReviewRequired: true, routeAuthorityGranted: false, replayIdempotent: true,
      changedDecisionRejected: true, transactionRolledBack: true, migrationCountUnchanged: true })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* close transaction before disconnect */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z_]{1,32}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "REGISTRY_IDENTITY_REVIEW_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
