import { readFile } from "node:fs/promises";

const migration = await readFile("supabase/migrations/20261130000020_owner_selected_model_identity_review.sql", "utf8");
const normalizedMigration = migration.toLowerCase();
for (const required of [
  "CREATE TABLE public.registry_model_identity_candidate_reviews",
  "FORCE ROW LEVEL SECURITY",
  "registry_model_identity_candidate_reviews_append_only",
  "p_confirmation, '') <> 'I_REVIEWED_THIS_MODEL_IDENTITY'",
  "membership.role = 'owner'",
  "manifest.source_key = 'openrouter.public-models'",
  "manifest.response_schema_revision = 'openrouter.models.v1'",
  "latest.sync_job_id <> p_sync_job_id or latest.scan_fence <> p_scan_fence",
  "candidate.candidate_digest = p_candidate_digest",
  "v_candidate.candidate_digest <> encode(extensions.digest(convert_to(v_candidate.candidate::text, 'UTF8'), 'sha256'), 'hex')",
  "coalesce(v_candidate.candidate->>'lifecycle', 'unknown') not in ('active', 'unknown')",
  "REGISTRY_REVIEW_CANDIDATE_EVIDENCE_INVALID",
  "authority', 'selected_identity_only_no_route_authority'",
  "'routeAuthorityGranted', false",
  "to noitra_web, postgres",
]) {
  if (!normalizedMigration.includes(required.toLowerCase())) throw new Error(`SELECTED_MODEL_REVIEW_REQUIREMENT_MISSING:${required}`);
}
const sqlBody = migration.replace(/^(?:\s*--[^\r\n]*(?:\r?\n|$))*/u, "").trim();
if (!/^begin;[\s\S]*commit;$/iu.test(sqlBody)
  || /grant\s+(?:update|delete|all)\b/iu.test(migration)) {
  throw new Error("SELECTED_MODEL_REVIEW_MIGRATION_BOUNDARY_INVALID");
}

const api = await readFile("apps/web/src/app/api/v1/workspaces/[workspaceId]/model-identity-review/route.ts", "utf8");
const contract = await readFile("packages/contracts/src/v1/model-identity-review.ts", "utf8");
const ui = await readFile("apps/web/src/components/settings/model-identity-review.tsx", "utf8");
for (const [source, requirements, code] of [
  [api, ["searchParams.get(\"review\") === \"selected-model\"", "review_registry_model_identity_candidate_for_owner_v1", "RegistryModelIdentityCandidateReviewReceiptV1"], "API"],
  [contract, ["RegistryModelIdentityCandidateReviewRequestV1", "I_REVIEWED_THIS_MODEL_IDENTITY", "RegistryModelIdentityCandidateReviewReceiptV1"], "CONTRACT"],
  [ui, ["reviewSelectedIdentity", "captured source evidence", "routeAuthorityGranted", 'new Set(["active", "unknown"])', "Availability unverified"], "UI"],
]) {
  for (const required of requirements) {
    if (!source.includes(required)) throw new Error(`SELECTED_MODEL_REVIEW_${code}_REQUIREMENT_MISSING:${required}`);
  }
}

process.stdout.write("Verified exact-model identity review, current-scan source binding, owner authorization, and no-route-authority boundary.\n");
