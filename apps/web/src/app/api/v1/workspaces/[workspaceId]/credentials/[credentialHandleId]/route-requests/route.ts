import { NextRequest, NextResponse } from "next/server";
import { ByokModelRouteReviewRequestBodyV1, ByokModelRouteReviewRequestReceiptV1,
  ByokModelRouteReviewRequestsV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string; credentialHandleId: string }> };
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "credentials.route_review.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, credentialHandleId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(credentialHandleId).success) return apiError("NOT_FOUND", 404);
  const workspace = workspaceId.toLowerCase();
  const credential = credentialHandleId.toLowerCase();
  try {
    const rows = await queryRows<{ requests: unknown }>("web",
      "select private.list_byok_model_route_review_requests_v1($1::uuid,$2::uuid,$3::uuid) as requests",
      [actor, workspace, credential]);
    const result = ByokModelRouteReviewRequestsV1.safeParse(rows[0]?.requests);
    if (!result.success || result.data.workspaceId !== workspace || result.data.credentialHandleId !== credential) {
      return apiFailure(new Error("BYOK_ROUTE_REVIEW_REQUESTS_INVALID"), "credentials.route_review.list", "CREDENTIALS_UNAVAILABLE");
    }
    return NextResponse.json(result.data, { headers: privateHeaders });
  } catch (error) { return mapDatabaseError(error, "CREDENTIALS_UNAVAILABLE", "credentials.route_review.list"); }
}

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  const body = ByokModelRouteReviewRequestBodyV1.safeParse(raw);
  if (!body.success) return apiError("INVALID_REQUEST", 400);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "credentials.route_review.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, credentialHandleId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(credentialHandleId).success) return apiError("NOT_FOUND", 404);
  const workspace = workspaceId.toLowerCase();
  const credential = credentialHandleId.toLowerCase();
  try {
    const rows = await queryRows<{ receipt: unknown }>("web",
      "select private.request_byok_model_route_review_v1($1::uuid,$2::uuid,$3::uuid,$4::text) as receipt",
      [actor, workspace, credential, body.data.modelId]);
    const result = ByokModelRouteReviewRequestReceiptV1.safeParse(rows[0]?.receipt);
    if (!result.success || result.data.workspaceId !== workspace || result.data.credentialHandleId !== credential
      || result.data.modelId !== body.data.modelId) {
      return apiFailure(new Error("BYOK_ROUTE_REVIEW_RECEIPT_INVALID"), "credentials.route_review.create", "CREDENTIALS_UNAVAILABLE");
    }
    return NextResponse.json(result.data, { headers: privateHeaders });
  } catch (error) { return mapDatabaseError(error, "CREDENTIALS_UNAVAILABLE", "credentials.route_review.create"); }
}
