import { NextRequest, NextResponse } from "next/server";
import { ByokCredentialModelListV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, mapDatabaseError } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string; credentialHandleId: string }> };
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "credentials.models.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, credentialHandleId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(credentialHandleId).success) {
    return apiError("NOT_FOUND", 404);
  }
  try {
    const rows = await queryRows<{ catalog: unknown }>("web",
      "select private.list_byok_credential_models($1::uuid,$2::uuid,$3::uuid) as catalog",
      [actor, workspaceId, credentialHandleId]);
    const result = ByokCredentialModelListV1.safeParse(rows[0]?.catalog);
    if (!result.success) return apiFailure(new Error("CREDENTIAL_MODEL_CATALOG_INVALID"), "credentials.models.projection", "CREDENTIALS_UNAVAILABLE");
    return NextResponse.json(result.data, { headers: privateHeaders });
  } catch (error) { return mapDatabaseError(error, "CREDENTIALS_UNAVAILABLE", "credentials.models.list"); }
}
