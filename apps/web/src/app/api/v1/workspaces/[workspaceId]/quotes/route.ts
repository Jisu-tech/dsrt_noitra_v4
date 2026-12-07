import { NextRequest, NextResponse } from "next/server";
import { QuoteRequestV1, QuoteResponseV1, UuidV1 } from "@noitra/contracts/v1";
import { digestJson } from "@noitra/admission";
import { queryRows } from "@noitra/persistence";
import { MODEL_EXECUTION_RELEASED_V1, webRuntimeConfig } from "@noitra/runtime-config";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ workspaceId: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  const parsed = QuoteRequestV1.safeParse(raw);
  if (!parsed.success) return apiError("INVALID_REQUEST", 400);
  if (parsed.data.mode.kind !== "work") return apiError("MODE_FORBIDDEN", 403);
  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.quote", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  const digest = digestJson(parsed.data);
  try {
    const config = webRuntimeConfig(process.env);
    if (config.NOITRA_PRODUCT_PROFILE === "live" && !MODEL_EXECUTION_RELEASED_V1) {
      return apiError("MODEL_EXECUTION_NOT_RELEASED", 503);
    }
    const quoteSql = config.NOITRA_PRODUCT_PROFILE === "live"
      ? "select private.create_live_work_quote_with_route_authority($1::uuid,$2::uuid,$3::jsonb,$4::text,$5::text) as quote"
      : config.NOITRA_ROUTE_AUTHORITY_PROFILE === "work_managed_pool"
        ? "select private.create_work_quote_with_route_authority($1::uuid,$2::uuid,$3::jsonb,$4::text,$5::text) as quote"
        : "select private.create_work_quote($1::uuid,$2::uuid,$3::jsonb,$4::text,$5::text) as quote";
    const rows = await queryRows<{ quote: unknown }>("web", quoteSql, [actor, workspaceId, JSON.stringify(parsed.data), digest, config.NOITRA_ADMISSION_POLICY_REVISION]);
    const quote = QuoteResponseV1.safeParse(rows[0]?.quote);
    if (!quote.success) return apiFailure(new Error("QUOTE_CONTRACT_INVALID"), "quote.response_projection", "ADMISSION_UNAVAILABLE");
    return NextResponse.json(quote.data, { status: 200, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "quote.create"); }
}



