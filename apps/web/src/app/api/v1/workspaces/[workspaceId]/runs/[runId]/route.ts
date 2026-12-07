import { NextRequest, NextResponse } from "next/server";
import { UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, mapDatabaseError } from "@/lib/http/api";
import { projectPublicRunSnapshotV1 } from "@/lib/http/run-projection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string; runId: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.run_snapshot", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, runId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(runId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ run: unknown }>("web", "select private.get_run($1::uuid,$2::uuid,$3::uuid) as run", [actor, workspaceId, runId]);
    if (!rows[0]) return apiError("NOT_FOUND", 404);
    const run = projectPublicRunSnapshotV1(rows[0].run);
    if (!run) return apiFailure(new Error("RUN_SNAPSHOT_CONTRACT_INVALID"), "run_snapshot.projection", "ADMISSION_UNAVAILABLE");
    return NextResponse.json(run, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "run_snapshot.read"); }
}


