import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const LIST_FN = "private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)";
const FULL_REVIEW_FN = "private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)";
const SELECTED_REVIEW_FN = "private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)";

function fail(code) { throw new Error(code); }
function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  if (!new Set(["postgres:", "postgresql:"]).has(url.protocol) || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}` || url.port !== "5432") fail("DATABASE_TARGET_INVALID");
  return { urlText, caFile };
}

async function main() {
  const { urlText, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-owner-identity-review-audit" });
  try {
    await client.connect();
    const state = (await client.query(`select current_database() as db,current_user as role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as migration_head`)).rows[0];
    if (state.db !== "postgres" || state.role !== "postgres" || Number(state.migration_count) !== 265
      || state.migration_head !== "20261206000010") fail("HOSTED_MIGRATION_HEAD_UNEXPECTED");
    const functions = (await client.query(`select
      pg_get_functiondef($1::regprocedure) as list_def,
      pg_get_functiondef($2::regprocedure) as full_review_def,
      pg_get_functiondef($3::regprocedure) as selected_review_def,
      pg_get_functiondef('private.read_evaluation_context_pack_v1(uuid,uuid,uuid)'::regprocedure) as verifier_pack_def,
      pg_get_functiondef('private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)'::regprocedure) as fragment_def,
      pg_catalog.pg_get_userbyid((select proowner from pg_proc where oid=$3::regprocedure)) as selected_owner,
      pg_catalog.pg_get_userbyid((select proowner from pg_proc where oid='private.read_evaluation_context_pack_v1(uuid,uuid,uuid)'::regprocedure)) as verifier_owner,
      has_function_privilege('noitra_web',$3::regprocedure,'EXECUTE') as web_review_execute,
      has_function_privilege('noitra_worker',$3::regprocedure,'EXECUTE') as worker_review_execute,
      has_function_privilege('noitra_verifier','private.read_evaluation_context_pack_v1(uuid,uuid,uuid)','EXECUTE') as verifier_pack_execute,
      has_function_privilege('noitra_verifier','private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)','EXECUTE') as verifier_fragment_execute,
      has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') as web_candidate_table_read,
      has_table_privilege('noitra_web','private.context_packs','SELECT') as web_context_table_read`,
    [LIST_FN, FULL_REVIEW_FN, SELECTED_REVIEW_FN])).rows[0];
    for (const [key, def] of [["list", functions.list_def], ["full_review", functions.full_review_def], ["selected_review", functions.selected_review_def]]) {
      if (!def.includes("groq.public-models") || !def.includes("openrouter.public-models")) fail(`HOSTED_${key.toUpperCase()}_SOURCE_SCOPE_MISSING`);
    }
    if (!functions.selected_review_def.includes("groq.public-models.html.v1")
      || !functions.selected_review_def.includes("v_candidate.parser_revision <> v_scan.response_schema_revision")
      || !functions.selected_review_def.includes("'routeAuthorityGranted', false")
      || !functions.fragment_def.includes("p_purpose = any(g.allowed_purposes)")
      || functions.selected_owner !== "noitra_rpc_owner" || functions.verifier_owner !== "noitra_rpc_owner"
      || functions.web_review_execute !== true || functions.worker_review_execute !== false
      || functions.verifier_pack_execute !== true || functions.verifier_fragment_execute !== true
      || functions.web_candidate_table_read !== false || functions.web_context_table_read !== false) {
      fail("HOSTED_IDENTITY_REVIEW_PRIVILEGE_OR_SCOPE_CHECK_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, strictTls: true,
      migrationLedger: `${state.migration_count}/${state.migration_head}`,
      groqAndOpenRouterIdentitySources: true, selectedParserBoundToManifest: true,
      routeAuthorityGranted: false, selectedReviewOwner: functions.selected_owner,
      webSelectedReviewExecute: functions.web_review_execute, workerSelectedReviewDenied: !functions.worker_review_execute,
      verifierScopedContextRpcs: functions.verifier_pack_execute && functions.verifier_fragment_execute,
      directWebCandidateRead: functions.web_candidate_table_read, directWebContextRead: functions.web_context_table_read })}\n`);
  } finally { await client.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message) ? error.message : "HOSTED_GROQ_IDENTITY_AUDIT_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
