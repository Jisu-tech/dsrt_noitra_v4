import { NextRequest, NextResponse } from "next/server";
import { RegistryModelIdentityCandidateReviewReceiptV1, RegistryModelIdentityCandidateReviewRequestV1,
  RegistryModelIdentityReviewPageV1, RegistryModelIdentityReviewReceiptV1,
  RegistryModelIdentityReviewRequestV1, RegistryOpenRouterRouteFactsPageV1,
  RegistryOpenRouterRouteFactsReviewReceiptV1, RegistryOpenRouterRouteFactsReviewRequestV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: NextRequest, context: Context) {
  const workspaceId = await workspaceIdFrom(context);
  if (!workspaceId) return apiError("INVALID_REQUEST", 400);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "registry.identity_review.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  try {
    if (_request.nextUrl.searchParams.get("projection") === "openrouter-route-facts") {
      const rows = await queryRows<{ review: unknown }>("web",
        "select private.get_registry_openrouter_route_facts_for_owner_review_v1($1::uuid,$2::uuid) as review",
        [actor, workspaceId]);
      const routeFacts = RegistryOpenRouterRouteFactsPageV1.safeParse(rows[0]?.review);
      if (!routeFacts.success || routeFacts.data.workspaceId !== workspaceId) {
        return apiFailure(new Error("REGISTRY_ROUTE_FACT_REVIEW_RESPONSE_INVALID"),
          "registry.route_fact_review.response", "ADMISSION_UNAVAILABLE");
      }
      return NextResponse.json(routeFacts.data, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
    }
    const rows = await queryRows<{ review: unknown }>("web",
      "select private.list_registry_model_identity_candidates_for_owner_v1($1::uuid,$2::uuid) as review",
      [actor, workspaceId]);
    const parsed = RegistryModelIdentityReviewPageV1.safeParse(rows[0]?.review);
    if (!parsed.success || parsed.data.workspaceId !== workspaceId) {
      return apiFailure(new Error("REGISTRY_IDENTITY_REVIEW_RESPONSE_INVALID"), "registry.identity_review.response", "ADMISSION_UNAVAILABLE");
    }
    return NextResponse.json(parsed.data, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return reviewDatabaseFailure(error, "registry.identity_review.list"); }
}

export async function POST(request: NextRequest, context: Context) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const workspaceId = await workspaceIdFrom(context);
  if (!workspaceId) return apiError("INVALID_REQUEST", 400);
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  if (request.nextUrl.searchParams.get("projection") === "openrouter-route-facts") {
    const factsRequest = RegistryOpenRouterRouteFactsReviewRequestV1.safeParse(raw);
    if (!factsRequest.success) return apiError("INVALID_REQUEST", 400);
    let actor: string | null;
    try { actor = await authenticatedActor(); }
    catch (error) { return apiFailure(error, "registry.route_fact_review.auth", "AUTH_UNAVAILABLE"); }
    if (!actor) return apiError("AUTH_REQUIRED", 401);
    try {
      const rows = await queryRows<{ receipt: unknown }>("web",
        `select private.review_openrouter_route_facts_for_owner_v1(
          $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::integer,$7::text,$8::text) as receipt`,
        [actor, workspaceId, factsRequest.data.syncJobId, factsRequest.data.scanFence,
          factsRequest.data.sourceManifestId, factsRequest.data.candidateCount,
          factsRequest.data.candidateSetDigest, factsRequest.data.confirmation]);
      const receipt = RegistryOpenRouterRouteFactsReviewReceiptV1.safeParse(rows[0]?.receipt);
      if (!receipt.success || receipt.data.syncJobId !== factsRequest.data.syncJobId
        || receipt.data.scanFence !== factsRequest.data.scanFence
        || receipt.data.sourceManifestId !== factsRequest.data.sourceManifestId
        || receipt.data.candidateCount !== factsRequest.data.candidateCount
        || receipt.data.candidateSetDigest !== factsRequest.data.candidateSetDigest) {
        return apiFailure(new Error("REGISTRY_ROUTE_FACT_REVIEW_RECEIPT_INVALID"),
          "registry.route_fact_review.receipt", "ADMISSION_UNAVAILABLE");
      }
      return NextResponse.json(receipt.data, { headers: {
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      } });
    } catch (error) { return reviewDatabaseFailure(error, "registry.route_fact_review.review"); }
  }
  if (request.nextUrl.searchParams.get("review") === "selected-model") {
    const selectedRequest = RegistryModelIdentityCandidateReviewRequestV1.safeParse(raw);
    if (!selectedRequest.success) return apiError("INVALID_REQUEST", 400);
    let actor: string | null;
    try { actor = await authenticatedActor(); }
    catch (error) { return apiFailure(error, "registry.identity_review.auth", "AUTH_UNAVAILABLE"); }
    if (!actor) return apiError("AUTH_REQUIRED", 401);
    try {
      const rows = await queryRows<{ receipt: unknown }>("web",
        `select private.review_registry_model_identity_candidate_for_owner_v1(
          $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::text,$7::text,$8::text) as receipt`,
        [actor, workspaceId, selectedRequest.data.syncJobId, selectedRequest.data.scanFence,
          selectedRequest.data.sourceManifestId, selectedRequest.data.modelId,
          selectedRequest.data.candidateDigest, selectedRequest.data.confirmation]);
      const receipt = RegistryModelIdentityCandidateReviewReceiptV1.safeParse(rows[0]?.receipt);
      if (!receipt.success || receipt.data.syncJobId !== selectedRequest.data.syncJobId
        || receipt.data.scanFence !== selectedRequest.data.scanFence
        || receipt.data.sourceManifestId !== selectedRequest.data.sourceManifestId
        || receipt.data.modelId !== selectedRequest.data.modelId
        || receipt.data.candidateDigest !== selectedRequest.data.candidateDigest) {
        return apiFailure(new Error("REGISTRY_SELECTED_IDENTITY_REVIEW_RECEIPT_INVALID"),
          "registry.identity_review.selected_receipt", "ADMISSION_UNAVAILABLE");
      }
      return NextResponse.json(receipt.data, { headers: {
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      } });
    } catch (error) { return reviewDatabaseFailure(error, "registry.identity_review.selected"); }
  }
  const requestBody = RegistryModelIdentityReviewRequestV1.safeParse(raw);
  if (!requestBody.success) return apiError("INVALID_REQUEST", 400);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "registry.identity_review.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  try {
    const rows = await queryRows<{ receipt: unknown }>("web",
      `select private.review_registry_model_identity_candidates_for_owner_v1(
        $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::integer,$7::text,$8::text) as receipt`,
      [actor, workspaceId, requestBody.data.syncJobId, requestBody.data.scanFence,
        requestBody.data.sourceManifestId, requestBody.data.candidateCount,
        requestBody.data.candidateSetDigest, requestBody.data.confirmation]);
    const receipt = RegistryModelIdentityReviewReceiptV1.safeParse(rows[0]?.receipt);
    if (!receipt.success || receipt.data.syncJobId !== requestBody.data.syncJobId
      || receipt.data.scanFence !== requestBody.data.scanFence
      || receipt.data.sourceManifestId !== requestBody.data.sourceManifestId
      || receipt.data.candidateCount !== requestBody.data.candidateCount
      || receipt.data.candidateSetDigest !== requestBody.data.candidateSetDigest) {
      return apiFailure(new Error("REGISTRY_IDENTITY_REVIEW_RECEIPT_INVALID"), "registry.identity_review.receipt", "ADMISSION_UNAVAILABLE");
    }
    return NextResponse.json(receipt.data, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return reviewDatabaseFailure(error, "registry.identity_review.review"); }
}

async function workspaceIdFrom(context: Context): Promise<string | null> {
  const params = await context.params;
  const parsed = UuidV1.safeParse(params.workspaceId);
  return parsed.success ? parsed.data : null;
}

function reviewDatabaseFailure(error: unknown, operation: string): NextResponse {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("REGISTRY_IDENTITY_REVIEW_FORBIDDEN") || message.includes("REGISTRY_REVIEW_FORBIDDEN")) return apiError("REGISTRY_REVIEW_FORBIDDEN", 403);
  if (message.includes("REGISTRY_IDENTITY_REVIEW_NOT_READY") || message.includes("REGISTRY_REVIEW_NOT_READY")) return apiError("REGISTRY_REVIEW_NOT_READY", 409);
  if (message.includes("REGISTRY_IDENTITY_REVIEW_STALE") || message.includes("REGISTRY_IDENTITY_REVIEW_CANDIDATE_SET_MISMATCH")
    || message.includes("REGISTRY_IDENTITY_CANDIDATE_SET_INVALID") || message.includes("REGISTRY_REVIEW_STALE")
    || message.includes("REGISTRY_REVIEW_CANDIDATE_SET_MISMATCH") || message.includes("REGISTRY_ROUTE_FACT_SET_INVALID")
    || message.includes("REGISTRY_IDENTITY_REVIEW_CANDIDATE_INVALID")
    || message.includes("REGISTRY_REVIEW_CANDIDATE_EVIDENCE_INVALID")) {
    return apiError("REGISTRY_REVIEW_CONFLICT", 409);
  }
  return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", operation);
}
