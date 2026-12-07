import { NextRequest, NextResponse } from "next/server";
import { RunStatusV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError } from "@/lib/http/api";
import { projectPublicRunSnapshotV1 } from "@/lib/http/run-projection";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string; runId: string }> };
const LiveCancellationReceiptV1 = z.strictObject({ schemaVersion: z.literal(1), runId: UuidV1,
  profile: z.literal("live"), status: RunStatusV1, changed: z.boolean() });

function isFixtureProfileMismatch(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error) || !("message" in error)) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === "P0001" && candidate.message === "PROFILE_MISMATCH";
}

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "run.cancel.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);

  const { workspaceId, runId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(runId).success) return apiError("NOT_FOUND", 404);
  try {
    try {
      await queryRows("web", "select private.cancel_fixture_run($1::uuid,$2::uuid,$3::uuid) as result", [actor, workspaceId, runId]);
    } catch (error) {
      if (!isFixtureProfileMismatch(error)) throw error;
      const rows = await queryRows<{ receipt: unknown }>("web",
        "select private.cancel_live_run_v1($1::uuid,$2::uuid,$3::uuid) as receipt", [actor, workspaceId, runId]);
      const receipt = LiveCancellationReceiptV1.safeParse(rows[0]?.receipt);
      if (!receipt.success || receipt.data.runId !== runId.toLowerCase()) {
        return apiFailure(new Error("LIVE_RUN_CANCELLATION_RECEIPT_INVALID"), "run.cancel.live_projection", "ADMISSION_UNAVAILABLE");
      }
    }
    const rows = await queryRows<{ run: unknown }>("web", "select private.get_run($1::uuid,$2::uuid,$3::uuid) as run", [actor, workspaceId, runId]);
    if (!rows[0]) return apiError("NOT_FOUND", 404);
    const run = projectPublicRunSnapshotV1(rows[0].run);
    if (!run) return apiFailure(new Error("RUN_SNAPSHOT_CONTRACT_INVALID"), "run.cancel.projection", "ADMISSION_UNAVAILABLE");
    return NextResponse.json(run, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "run.cancel"); }
}
