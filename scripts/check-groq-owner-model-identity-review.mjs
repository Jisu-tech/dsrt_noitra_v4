import { readFile } from "node:fs/promises";

const migration = await readFile(
  "supabase/migrations/20261206000008_groq_owner_model_identity_review.sql",
  "utf8",
);
const normalized = migration.toLowerCase().replace(/\s+/gu, " ");
const requiredSql = [
  "set local role noitra_rpc_owner",
  "private.list_registry_model_identity_candidates_for_owner_v1",
  "private.review_registry_model_identity_candidates_for_owner_v1",
  "private.review_registry_model_identity_candidate_for_owner_v1",
  "manifest.source_key = 'groq.public-models' and manifest.response_schema_revision = 'groq.public-models.html.v1'",
  "manifest.source_key = 'openrouter.public-models' and manifest.response_schema_revision = 'openrouter.models.v1'",
  "v_candidate.parser_revision <> v_scan.response_schema_revision",
  "membership.role = 'owner'",
  "latest.sync_job_id <> p_sync_job_id or latest.scan_fence <> p_scan_fence",
  "authority', 'selected_identity_only_no_route_authority'",
  "'routeauthoritygranted', false",
];
for (const requirement of requiredSql) {
  if (!normalized.includes(requirement)) throw new Error(`GROQ_IDENTITY_REVIEW_SQL_REQUIREMENT_MISSING:${requirement}`);
}
const sqlBody = migration.replace(/^(?:\s*--[^\r\n]*(?:\r?\n|$))*/u, "").trim();
if (!/^begin;[\s\S]*commit;$/iu.test(sqlBody) || /grant\s+(?:update|delete|all)\b/iu.test(migration)) {
  throw new Error("GROQ_IDENTITY_REVIEW_MIGRATION_BOUNDARY_INVALID");
}

const contract = await readFile("packages/contracts/src/v1/model-identity-review.ts", "utf8");
for (const requirement of [
  '"groq.public-models"',
  '"groq.public-models.html.v1"',
  "The parser revision must match its pinned model identity source.",
]) {
  if (!contract.includes(requirement)) throw new Error(`GROQ_IDENTITY_REVIEW_CONTRACT_REQUIREMENT_MISSING:${requirement}`);
}

const api = await readFile("apps/web/src/app/api/v1/workspaces/[workspaceId]/model-identity-review/route.ts", "utf8");
if (!api.includes("list_registry_model_identity_candidates_for_owner_v1")
  || !api.includes("review_registry_model_identity_candidate_for_owner_v1")) {
  throw new Error("GROQ_IDENTITY_REVIEW_API_BINDING_MISSING");
}
const ui = await readFile("apps/web/src/components/settings/model-identity-review.tsx", "utf8");
if (!ui.includes('review.scan.sourceKey === "groq.public-models"')
  || !ui.includes("Identity review does not approve account access, capability, pricing, endpoints, routes, data permissions, or sending task content.")) {
  throw new Error("GROQ_IDENTITY_REVIEW_UI_SOURCE_OR_AUTHORITY_BOUNDARY_MISSING");
}
process.stdout.write("Verified Groq source-pinned owner identity review, current-scan checks, source/parser binding, and no-route-authority boundary.\n");
