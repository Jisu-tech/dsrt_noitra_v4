import { NextRequest, NextResponse } from "next/server";
import { AdmissionReceiptV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, mapDatabaseError } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.submission_lookup", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const key = request.headers.get("idempotency-key");
  if (!key || key.length < 8 || key.length > 180 || /[\r\n]/.test(key)) return apiError("INVALID_REQUEST", 400);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ receipt: unknown }>("web", "select private.find_submission($1::uuid,$2::uuid,$3::text) as receipt", [actor, workspaceId, key]);
    if (!rows[0]?.receipt) return apiError("NOT_FOUND", 404);
    const receipt = AdmissionReceiptV1.safeParse(rows[0].receipt);
    if (!receipt.success) return apiFailure(new Error("SUBMISSION_RECEIPT_CONTRACT_INVALID"), "submission.response_projection", "ADMISSION_UNAVAILABLE");
    return NextResponse.json(receipt.data, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "submission.lookup"); }
}
