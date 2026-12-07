import { NextRequest, NextResponse } from "next/server";
import { ByokCredentialMutationResponseV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string; credentialHandleId: string }> };

export async function DELETE(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "credentials.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, credentialHandleId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(credentialHandleId).success) return apiError("NOT_FOUND", 404);
  try {
    const normalizedWorkspaceId = workspaceId.toLowerCase();
    const normalizedCredentialId = credentialHandleId.toLowerCase();
    const rows = await queryRows<{ credential: unknown }>("web",
      "select private.revoke_byok_vault_credential($1::uuid,$2::uuid,$3::uuid) as credential",
      [actor, normalizedWorkspaceId, normalizedCredentialId]);
    const result = ByokCredentialMutationResponseV1.safeParse(rows[0]?.credential);
    if (!result.success || result.data.credentialHandleId !== normalizedCredentialId || result.data.state !== "revoked") {
      return apiFailure(new Error("CREDENTIAL_REVOKE_RESPONSE_INVALID"), "credentials.revoke_projection", "CREDENTIALS_UNAVAILABLE");
    }
    return NextResponse.json(result.data, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "CREDENTIALS_UNAVAILABLE", "credentials.revoke"); }
}
