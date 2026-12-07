import { NextRequest, NextResponse } from "next/server";
import { UuidV1 } from "@noitra/contracts/v1";
import { WorkRouteQuoteRequestV2, WorkRouteQuoteResponseV2 } from "@noitra/contracts/v2";
import { digestJson } from "@noitra/admission";
import { queryRows } from "@noitra/persistence";
import { MODEL_EXECUTION_RELEASED_V1, webRuntimeConfig } from "@noitra/runtime-config";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, hasWorkAttachments, mapDatabaseError, readBoundedJson } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ workspaceId: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  if (hasWorkAttachments(raw)) return apiError("ATTACHMENTS_UNAVAILABLE", 422);
  const parsed = WorkRouteQuoteRequestV2.safeParse(raw);
  if (!parsed.success) return apiError("INVALID_REQUEST", 400);
  if (parsed.data.mode.kind !== "work") return apiError("MODE_FORBIDDEN", 403);
  if (parsed.data.mode.routeSelection.kind !== "byok_model") {
    return apiFailure(new Error("WORK_MANAGED_AUTO_V2_QUOTE_UNAVAILABLE"), "quote.v2_managed_auto", "ADMISSION_UNAVAILABLE");
  }

  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "auth.quote_v2", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);

  try {
    const config = webRuntimeConfig(process.env);
    if (!MODEL_EXECUTION_RELEASED_V1) return apiError("MODEL_EXECUTION_NOT_RELEASED", 503);
    if (config.NOITRA_PRODUCT_PROFILE !== "live" || config.NOITRA_WORK_BYOK_PROFILE !== "enabled") {
      return apiError("ADMISSION_UNAVAILABLE", 503);
    }
    const rows = await queryRows<{ quote: unknown }>("web",
      "select private.create_live_work_byok_quote_v2($1::uuid,$2::uuid,$3::jsonb,$4::text,$5::text) as quote",
      [actor, workspaceId, JSON.stringify(parsed.data), digestJson(parsed.data), config.NOITRA_ADMISSION_POLICY_REVISION]);
    const quote = WorkRouteQuoteResponseV2.safeParse(rows[0]?.quote);
    if (!quote.success) return apiFailure(new Error("WORK_BYOK_QUOTE_CONTRACT_INVALID"), "quote.v2_response_projection", "ADMISSION_UNAVAILABLE");
    return NextResponse.json(quote.data, { status: 200, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "quote.v2_create");
  }
}
