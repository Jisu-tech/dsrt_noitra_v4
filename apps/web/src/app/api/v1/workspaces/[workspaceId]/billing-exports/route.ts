import { NextRequest, NextResponse } from "next/server";
import { ProviderBillingExportUploadBeginRequestV1, ProviderBillingExportUploadListV1, ProviderBillingExportUploadReceiptV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string }> };
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

/** List the most recent 50 owner-submitted exports without exposing source bytes. */
export async function GET(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "billing_export.auth", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const result = await queryRows<{ uploads: unknown }>("web",
      "select private.list_provider_billing_export_uploads_for_owner_v1($1::uuid,$2::uuid)->'uploads' as uploads",
      [actor, workspaceId]);
    const parsed = ProviderBillingExportUploadListV1.safeParse({ schemaVersion: 1, uploads: result[0]?.uploads });
    if (!parsed.success) return apiFailure(new Error("PROVIDER_BILLING_EXPORT_LIST_INVALID"),
      "billing_export.list_receipt", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
    return NextResponse.json(parsed.data, { headers: privateHeaders });
  } catch (error) {
    return mapDatabaseError(error, "PROVIDER_BILLING_EXPORT_UNAVAILABLE", "billing_export.list");
  }
}

/** Prepare an owner-scoped export record. File bytes are uploaded separately to the private broker. */
export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  if (raw === "INVALID_JSON") return apiError("PROVIDER_BILLING_EXPORT_INVALID", 400);
  const body = ProviderBillingExportUploadBeginRequestV1.safeParse(raw);
  if (!body.success) return apiError("PROVIDER_BILLING_EXPORT_INVALID", 400);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "billing_export.auth", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const result = await queryRows<{ receipt: unknown }>("web",
      "select private.begin_provider_billing_export_upload_v1($1::uuid,$2::uuid,$3::jsonb) as receipt",
      [actor, workspaceId, JSON.stringify(body.data)]);
    const receipt = ProviderBillingExportUploadReceiptV1.safeParse(result[0]?.receipt);
    if (!receipt.success || receipt.data.uploadId !== body.data.uploadId
      || receipt.data.provider !== body.data.provider || receipt.data.sha256 !== body.data.sha256
      || receipt.data.byteLength !== body.data.byteLength || receipt.data.reviewRequired !== true) {
      return apiFailure(new Error("PROVIDER_BILLING_EXPORT_RECEIPT_INVALID"), "billing_export.begin_receipt", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
    }
    return NextResponse.json(receipt.data, { status: receipt.data.replayed ? 200 : 201, headers: privateHeaders });
  } catch (error) {
    return mapDatabaseError(error, "PROVIDER_BILLING_EXPORT_UNAVAILABLE", "billing_export.begin");
  }
}
