import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 224;
const BASELINE_VERSION = "20261130000019";
const VERSION = "20261130000020";
const MIGRATION_NAME = `${VERSION}_owner_selected_model_identity_review.sql`;
const MIGRATION_PATH = `supabase/migrations/${MIGRATION_NAME}`;
const TABLE = "public.registry_model_identity_candidate_reviews";
const REVIEW = "private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function databaseUrl(value, expectedRole) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || pooler)
    || username !== (pooler ? `${expectedRole}.${REF}` : expectedRole) || pooler && url.port !== "5432") {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

async function connect(connectionString, ca, applicationName) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
  await client.connect();
  return client;
}

function runCli(args, adminUrl) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", adminUrl, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) {
    const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const password = new URL(adminUrl).password;
    let safe = raw.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(adminUrl, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const files = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (files.length !== 1 || files[0] !== MIGRATION_NAME) fail("UNEXPECTED_MIGRATION_SET");
}

async function verifyRollbackQualification(admin, migration) {
  const baseline = await admin.query(`select current_user as role, current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    to_regprocedure($1) is null as review_missing, to_regclass($2) is null as table_missing`, [REVIEW, TABLE]);
  const base = baseline.rows[0];
  if (base?.role !== "postgres" || Number(String(base.server_version).split(".", 1)[0]) !== 17
    || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION
    || base.review_missing !== true || base.table_missing !== true) fail("HOSTED_BASELINE_MISMATCH");

  await admin.query("begin");
  let transactionOpen = true;
  try {
    await admin.query("set transaction isolation level serializable");
    await admin.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "rollback_migration_qualification";
    const sql = migration.replace(/^\s*(?:--[^\r\n]*\r?\n\s*)*begin\s*;\s*/iu, "")
      .replace(/\s*commit\s*;\s*$/iu, "");
    try {
      await admin.query(sql);
    } catch (error) {
      const position = Number(error && typeof error === "object" && "position" in error ? error.position : NaN);
      const line = Number.isSafeInteger(position) && position > 0
        ? sql.slice(0, position - 1).split("\n").length
        : 0;
      if (line > 0) phase = `rollback_migration_line_${line}`;
      throw error;
    }

    phase = "rollback_privilege_check";
    const privileges = await admin.query(`select
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as function_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_execute,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web',$2,'SELECT') as web_direct_read_denied,
      coalesce((select relrowsecurity and relforcerowsecurity from pg_catalog.pg_class where oid=to_regclass($2)),false) as forced_rls,
      exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass($2) and tgname='registry_model_identity_candidate_reviews_append_only' and not tgisinternal) as append_only_trigger`,
    [REVIEW, TABLE]);
    if (Object.values(privileges.rows[0] ?? {}).some((value) => value !== true)) fail("PRIVILEGE_BOUNDARY_FAILED");

    phase = "rollback_owner_lookup";
    const owner = await admin.query(`select membership.user_id, membership.workspace_id
      from public.memberships membership join public.workspaces workspace on workspace.id=membership.workspace_id
      join auth.users account on account.id=membership.user_id
      where membership.role='owner' and membership.state='active' and workspace.state='active'
        and account.email_confirmed_at is not null order by membership.created_at limit 1`);
    if (owner.rowCount !== 1) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
    const actor = owner.rows[0];
    phase = "rollback_authoritative_candidate_read";
    const listing = await admin.query(
      "select private.list_registry_model_identity_candidates_for_owner_v1($1::uuid,$2::uuid) as body",
      [actor.user_id, actor.workspace_id]);
    const body = listing.rows[0]?.body;
    const scan = body?.scan;
    const selected = Array.isArray(body?.entries)
      ? body.entries.find((entry) => ["active", "unknown"].includes(entry?.lifecycle) && typeof entry?.modelId === "string"
        && /^[0-9a-f]{64}$/u.test(entry?.candidateDigest ?? ""))
      : null;
    if (body?.status !== "pending") fail("OWNER_REVIEW_STATUS_NOT_PENDING");
    if (body?.routeAuthorityGranted !== false) fail("OWNER_REVIEW_AUTHORITY_BOUNDARY_INVALID");
    if (!scan || typeof scan.syncJobId !== "string" || !/^\d+$/u.test(scan.scanFence ?? "")
      || typeof scan.manifestId !== "string") fail("OWNER_REVIEW_SCAN_INVALID");
    if (!selected) fail("ACTIVE_SOURCE_CANDIDATE_NOT_PRESENT_IN_OWNER_REVIEW");
    phase = "rollback_exact_candidate_lookup";
    const candidate = await admin.query(`select inventory.sync_job_id, inventory.scan_fence::text,
        inventory.source_manifest_id, inventory.provider_id, inventory.model_id, inventory.candidate_digest
      from public.registry_model_inventory_candidates inventory
      where inventory.sync_job_id=$1::uuid and inventory.scan_fence=$2::bigint
        and inventory.source_manifest_id=$3::uuid and inventory.model_id=$4
        and inventory.candidate_digest=$5 and inventory.parser_revision='openrouter.models.v1'
        and coalesce(inventory.candidate->>'lifecycle','unknown') in ('active','unknown')`,
    [scan.syncJobId, scan.scanFence, scan.manifestId, selected.modelId, selected.candidateDigest]);
    if (candidate.rowCount !== 1) fail("ACTIVE_SOURCE_CANDIDATE_NOT_FOUND");
    const model = candidate.rows[0];
    phase = "rollback_selected_identity_review_rpc";
    const result = await admin.query(`select ${REVIEW.split("(")[0]}(
      $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::text,$7::text,$8::text) as receipt`,
    [actor.user_id, actor.workspace_id, model.sync_job_id, model.scan_fence, model.source_manifest_id,
      model.model_id, model.candidate_digest, "I_REVIEWED_THIS_MODEL_IDENTITY"]);
    const receipt = result.rows[0]?.receipt;
    if (receipt?.schemaVersion !== 1 || receipt.status !== "reviewed" || receipt.modelId !== model.model_id
      || receipt.candidateDigest !== model.candidate_digest || receipt.routeAuthorityGranted !== false
      || !/^[0-9a-f]{64}$/u.test(receipt.decisionDigest ?? "")) fail("SELECTED_MODEL_REVIEW_RECEIPT_INVALID");
    phase = "rollback_selected_identity_persistence_check";
    const persisted = await admin.query(`select count(*)::integer as review_count,
        exists(select 1 from public.provider_model_identities identity
          where identity.provider_id=$1::uuid and identity.provider_model_id=$2) as identity_recorded,
        (select count(*)::integer from public.registry_model_identity_evidence evidence
          join public.registry_model_inventory_candidates candidate on candidate.id=evidence.candidate_id
          where candidate.sync_job_id=$3::uuid and candidate.model_id=$2) as evidence_count
      from public.registry_model_identity_candidate_reviews review
      where review.candidate_id=(select id from public.registry_model_inventory_candidates candidate
        where candidate.sync_job_id=$3::uuid and candidate.model_id=$2)`,
    [model.provider_id, model.model_id, model.sync_job_id]);
    const proof = persisted.rows[0];
    if (Number(proof?.review_count) !== 1 || proof.identity_recorded !== true || Number(proof.evidence_count) < 1) {
      fail("SELECTED_MODEL_REVIEW_PERSISTENCE_INVALID");
    }

    await admin.query("rollback"); transactionOpen = false;
    phase = "rollback_postcondition";
    const after = await admin.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as review_missing, to_regclass($2) is null as table_missing`, [REVIEW, TABLE]);
    const row = after.rows[0];
    if (Number(row?.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.review_missing !== true || row.table_missing !== true) fail("ROLLBACK_POSTCONDITION_FAILED");
    return { rollbackQualification: true, ownerAuthorization: true, sourceEvidenceVerified: true,
      exactIdentityRecordedTemporarily: true, routeAuthorityGranted: false, persistentMutation: false };
  } finally {
    if (transactionOpen) await admin.query("rollback").catch(() => undefined);
  }
}

async function postPushVerify(adminUrl, ca) {
  const admin = await connect(adminUrl, ca, "noitra-selected-model-identity-review-post-push");
  try {
    const { rows: [row] } = await admin.query(`select current_user as role, current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as function_present, to_regclass($2) is not null as table_present,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_execute,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web',$2,'SELECT') as web_direct_read_denied,
      coalesce((select relrowsecurity and relforcerowsecurity from pg_catalog.pg_class where oid=to_regclass($2)),false) as forced_rls,
      exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass($2) and tgname='registry_model_identity_candidate_reviews_append_only' and not tgisinternal) as append_only_trigger`,
    [REVIEW, TABLE]);
    if (row?.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== VERSION
      || row.function_present !== true || row.table_present !== true || row.web_execute !== true
      || row.worker_denied !== true || row.authenticated_denied !== true || row.anon_denied !== true
      || row.web_direct_read_denied !== true || row.forced_rls !== true || row.append_only_trigger !== true) {
      fail("HOSTED_POST_PUSH_CHECK_FAILED");
    }
    return { migrationCount: row.migration_count, latestMigration: row.latest_version,
      functionAvailableToWeb: true, workerAndBrowserDenied: true, directWebTableReadDenied: true,
      appendOnlyAndForcedRls: true };
  } finally { await admin.end(); }
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const adminUrl = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL, "postgres");
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("DATABASE_CA_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const migration = await readFile(MIGRATION_PATH, "utf8");
  const admin = await connect(adminUrl, ca, "noitra-selected-model-identity-review-qualification");
  let baseline;
  try {
    const { rows: [row] } = await admin.query(`select current_user as role, current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as function_present, to_regclass($2) is not null as table_present`, [REVIEW, TABLE]);
    baseline = row;
    if (row?.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17) fail("HOSTED_TARGET_MISMATCH");
  } finally { await admin.end(); }

  if (Number(baseline.migration_count) === BASELINE_COUNT + 1 && baseline.latest_version === VERSION
    && baseline.function_present === true && baseline.table_present === true) {
    phase = "already_applied_post_push_check";
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION_NAME, alreadyApplied: true,
      ...(await postPushVerify(adminUrl, ca)) })}\n`);
    return;
  }
  if (Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest_version !== BASELINE_VERSION
    || baseline.function_present !== false || baseline.table_present !== false) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

  phase = "rollback_qualification";
  const qualificationAdmin = await connect(adminUrl, ca, "noitra-selected-model-identity-rollback-qualification");
  let qualification;
  try { qualification = await verifyRollbackQualification(qualificationAdmin, migration); }
  finally { await qualificationAdmin.end(); }

  await mkdir(CACHE, { recursive: true });
  phase = "cli_load_check";
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply";
  runCli(["db", "push"], adminUrl);
  phase = "post_push_check";
  const verified = await postPushVerify(adminUrl, ca);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION_NAME,
    exactMigrationOnly: true, ...qualification, ...verified })}\n`);
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[A-Za-z0-9_]{1,32}$/u.test(error.code) ? error.code.toUpperCase() : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "SELECTED_MODEL_IDENTITY_REVIEW_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
