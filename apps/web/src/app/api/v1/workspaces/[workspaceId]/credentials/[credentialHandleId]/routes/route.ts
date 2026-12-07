import { NextRequest, NextResponse } from "next/server";
import { ByokExecutionRouteOptionsV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, mapDatabaseError } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string; credentialHandleId: string }> };
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try {
    actor = await authenticatedActor();
  } catch (error) {
    return apiFailure(error, "credentials.execution_routes.auth", "AUTH_UNAVAILABLE");
  }
  if (!actor) return apiError("AUTH_REQUIRED", 401);

  const { workspaceId, credentialHandleId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(credentialHandleId).success) {
    return apiError("NOT_FOUND", 404);
  }

  try {
    const normalizedWorkspaceId = workspaceId.toLowerCase();
    const normalizedCredentialId = credentialHandleId.toLowerCase();
    const rows = await queryRows<{ options: unknown }>(
      "web",
      "select private.list_byok_execution_route_options($1::uuid,$2::uuid,$3::uuid) as options",
      [actor, normalizedWorkspaceId, normalizedCredentialId],
    );
    const result = ByokExecutionRouteOptionsV1.safeParse(rows[0]?.options);
    if (
      !result.success ||
      result.data.workspaceId !== normalizedWorkspaceId ||
      result.data.credentialHandleId !== normalizedCredentialId ||
      result.data.routes.some((route) => route.credentialHandleId !== normalizedCredentialId)
    ) {
      return apiFailure(
        new Error("BYOK_EXECUTION_ROUTE_OPTIONS_INVALID"),
        "credentials.execution_routes.projection",
        "CREDENTIALS_UNAVAILABLE",
      );
    }
    return NextResponse.json(result.data, { headers: privateHeaders });
  } catch (error) {
    return mapDatabaseError(error, "CREDENTIALS_UNAVAILABLE", "credentials.execution_routes");
  }
}
