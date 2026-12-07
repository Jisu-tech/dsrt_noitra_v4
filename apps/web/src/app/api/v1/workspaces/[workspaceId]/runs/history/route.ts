import { NextResponse, type NextRequest } from "next/server";
import { RunHistoryV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, mapDatabaseError } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.run_history", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ history: unknown }>("web",
      "select private.list_recent_runs($1::uuid,$2::uuid,$3::integer) as history", [actor, workspaceId, 30]);
    const history = RunHistoryV1.safeParse(rows[0]?.history);
    if (!history.success) return apiFailure(new Error("RUN_HISTORY_CONTRACT_INVALID"), "run_history.projection", "ADMISSION_UNAVAILABLE");
    return NextResponse.json(history.data, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "run_history.read"); }
}
