import { NextRequest, NextResponse } from "next/server";
import { UuidV1, WorkspaceEntryV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { MODEL_EXECUTION_RELEASED_V1, webRuntimeConfig } from "@noitra/runtime-config";
import { apiError, apiFailure, authenticatedActor, mapDatabaseError } from "@/lib/http/api";
import { projectExecutableWorkspaceModes } from "@/lib/workspace-capabilities";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.workspace_entry", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ entry: unknown }>("web", "select private.get_entry($1::uuid,$2::uuid) as entry", [actor, workspaceId]);
    if (!rows[0]) return apiError("NOT_FOUND", 404);
    const entry = WorkspaceEntryV1.safeParse(rows[0].entry);
    if (!entry.success) return apiFailure(new Error("WORKSPACE_ENTRY_CONTRACT_INVALID"), "workspace.entry_projection", "ADMISSION_UNAVAILABLE");
    const projectedEntry = projectExecutableWorkspaceModes(entry.data);
    const config = webRuntimeConfig(process.env);
    // The database projection is intentionally fixture-safe. The server's
    // validated product/execution profile may promote the UI to the live path;
    // every quote and admission endpoint still rechecks that profile and all
    // workspace-specific route authority.
    const result = WorkspaceEntryV1.parse({
      ...projectedEntry,
      executionProfile: config.NOITRA_PRODUCT_PROFILE === "live"
        ? MODEL_EXECUTION_RELEASED_V1 ? "live" : "disabled" : "fixture",
      workByokEnabled: MODEL_EXECUTION_RELEASED_V1 && config.NOITRA_WORK_BYOK_PROFILE === "enabled"
        && projectedEntry.enabledModes.includes("work"),
      demoExecutionAvailable: config.NOITRA_DEMO_EXECUTION_PROFILE === "enabled"
        && config.NOITRA_DEMO_OWNER_ID === actor && config.NOITRA_DEMO_WORKSPACE_ID === workspaceId,
    });
    return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "workspace.entry"); }
}
