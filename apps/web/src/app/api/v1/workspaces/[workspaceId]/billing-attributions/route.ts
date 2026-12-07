import { NextRequest, NextResponse } from "next/server";
import {
  ProviderBillingAttributionCreateRequestV1,
  ProviderBillingAttributionListV1,
  ProviderBillingAttributionReceiptV1,
  ProviderBillingAttributionRevokeReceiptV1,
  ProviderBillingAttributionRevokeRequestV1,
  UuidV1,
} from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string }> };
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(_request: NextRequest, context: RouteContext) {
  const actor = await currentActor("billing_attribution.auth");
  if (typeof actor !== "string") return actor;
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ attributions: unknown }>("web",
      "select private.get_provider_billing_attributions_for_owner_v1($1::uuid,$2::uuid) as attributions",
      [actor, workspaceId]);
    const result = ProviderBillingAttributionListV1.safeParse(rows[0]?.attributions);
    if (!result.success) return apiFailure(new Error("PROVIDER_BILLING_ATTRIBUTION_LIST_INVALID"),
      "billing_attribution.list_receipt", "PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE");
    return NextResponse.json(result.data, { headers: privateHeaders });
  } catch (error) {
    return mapDatabaseError(error, "PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE", "billing_attribution.list");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  if (raw === "INVALID_JSON") return apiError("PROVIDER_BILLING_ATTRIBUTION_INVALID", 400);
  const body = ProviderBillingAttributionCreateRequestV1.safeParse(raw);
  if (!body.success) return apiError("PROVIDER_BILLING_ATTRIBUTION_INVALID", 400);
  const actor = await currentActor("billing_attribution.auth");
  if (typeof actor !== "string") return actor;
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ receipt: unknown }>("web",
      "select private.attest_provider_billing_attribution_for_owner_v1($1::uuid,$2::uuid,$3::jsonb) as receipt",
      [actor, workspaceId, JSON.stringify(body.data)]);
    const receipt = ProviderBillingAttributionReceiptV1.safeParse(rows[0]?.receipt);
    if (!receipt.success || receipt.data.attributionId !== body.data.attributionId
      || receipt.data.credentialHandleId !== body.data.credentialHandleId
      || receipt.data.credentialEpoch !== body.data.credentialEpoch
      || receipt.data.billingAccountRef !== body.data.billingAccountRef
      || receipt.data.providerScopeKind !== body.data.providerScopeKind
      || receipt.data.providerScopeRef !== body.data.providerScopeRef
      || receipt.data.settlementEligible !== false) {
      return apiFailure(new Error("PROVIDER_BILLING_ATTRIBUTION_RECEIPT_INVALID"),
        "billing_attribution.create_receipt", "PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE");
    }
    return NextResponse.json(receipt.data, { status: receipt.data.replayed ? 200 : 201, headers: privateHeaders });
  } catch (error) {
    return mapDatabaseError(error, "PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE", "billing_attribution.create");
  }
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  if (raw === "INVALID_JSON") return apiError("PROVIDER_BILLING_ATTRIBUTION_INVALID", 400);
  const body = ProviderBillingAttributionRevokeRequestV1.safeParse(raw);
  if (!body.success) return apiError("PROVIDER_BILLING_ATTRIBUTION_INVALID", 400);
  const actor = await currentActor("billing_attribution.auth");
  if (typeof actor !== "string") return actor;
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ receipt: unknown }>("web",
      "select private.revoke_provider_billing_attribution_for_owner_v1($1::uuid,$2::uuid,$3::uuid,$4::text) as receipt",
      [actor, workspaceId, body.data.attributionId, body.data.confirmation]);
    const receipt = ProviderBillingAttributionRevokeReceiptV1.safeParse(rows[0]?.receipt);
    if (!receipt.success || receipt.data.attributionId !== body.data.attributionId
      || receipt.data.settlementEligible !== false) {
      return apiFailure(new Error("PROVIDER_BILLING_ATTRIBUTION_REVOKE_RECEIPT_INVALID"),
        "billing_attribution.revoke_receipt", "PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE");
    }
    return NextResponse.json(receipt.data, { headers: privateHeaders });
  } catch (error) {
    return mapDatabaseError(error, "PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE", "billing_attribution.revoke");
  }
}

async function currentActor(operation: string): Promise<string | NextResponse> {
  try {
    const actor = await authenticatedActor();
    return actor ?? apiError("AUTH_REQUIRED", 401);
  } catch (error) {
    return apiFailure(error, operation, "AUTH_UNAVAILABLE");
  }
}
