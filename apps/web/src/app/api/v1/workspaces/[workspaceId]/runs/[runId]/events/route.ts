import { RunSnapshotV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, mapDatabaseError, reportApiFailure } from "@/lib/http/api";
import { projectPublicRunSnapshotV1 } from "@/lib/http/run-projection";
import type { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ workspaceId: string; runId: string }> };
const MAX_CURSOR = 9_223_372_036_854_775_807n;
const INITIAL_POLL_INTERVAL_MS = 1_500;
const MAX_IDLE_POLL_INTERVAL_MS = 6_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_STREAM_AGE_MS = 55_000;

async function readRun(actor: string, workspaceId: string, runId: string) {
  const rows = await queryRows<{ run: unknown }>("web", "select private.get_run($1::uuid,$2::uuid,$3::uuid) as run", [actor, workspaceId, runId]);
  if (!rows[0]) return null;
  const projected = projectPublicRunSnapshotV1(rows[0].run);
  if (!projected) throw new Error("RUN_SNAPSHOT_INVALID");
  return projected;
}

function isCursor(value: string | null): value is string {
  if (value === null || !/^(0|[1-9][0-9]{0,18})$/.test(value)) return false;
  try { return BigInt(value) <= MAX_CURSOR; } catch { return false; }
}

function isHistoryGap(snapshot: ReturnType<typeof RunSnapshotV1.parse>, cursor: string): boolean {
  const current = BigInt(snapshot.eventCursor);
  const previous = BigInt(cursor);
  if (previous > current) return true;
  if (current <= previous) return false;
  const oldest = snapshot.events[0]?.seq;
  return oldest !== undefined && BigInt(oldest) > previous + 1n;
}

export async function GET(request: NextRequest, context: RouteContext): Promise<Response> {
  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.run_progress", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);

  const { workspaceId, runId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(runId).success) return apiError("NOT_FOUND", 404);
  const initialCursor = request.headers.get("last-event-id");
  if (initialCursor !== null && !isCursor(initialCursor)) return apiError("INVALID_REQUEST", 400);

  try {
    const initial = await readRun(actor, workspaceId, runId);
    if (!initial) return apiError("NOT_FOUND", 404);
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "run_progress.open"); }

  const encoder = new TextEncoder();
  let clientCancelled = false;
  let wakePoll: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let stopped = false;
      let lastSnapshotVersion: string | null = null;
      let lastCursor = initialCursor;
      let lastHeartbeatAt = Date.now();
      const startedAt = Date.now();
      let pollIntervalMs = INITIAL_POLL_INTERVAL_MS;
      const close = () => {
        if (stopped) return;
        stopped = true;
        wakePoll?.();
        request.signal.removeEventListener("abort", onRequestAbort);
        try { controller.close(); } catch { /* The client may have disconnected. */ }
      };
      const onRequestAbort = () => {
        clientCancelled = true;
        wakePoll?.();
      };
      if (request.signal.aborted) clientCancelled = true;
      else request.signal.addEventListener("abort", onRequestAbort, { once: true });
      const enqueue = (frame: string): boolean => {
        if (stopped) return false;
        if (controller.desiredSize !== null && controller.desiredSize <= 0) { close(); return false; }
        try { controller.enqueue(encoder.encode(frame)); return true; }
        catch { close(); return false; }
      };
      const emitSignal = (snapshot: ReturnType<typeof RunSnapshotV1.parse>, initialFrame: boolean): boolean => {
        const eventName = initialFrame
          ? lastCursor !== null && isHistoryGap(snapshot, lastCursor) ? "reset" : "sync"
          : "progress";
        const signal = {
          schemaVersion: 1,
          eventCursor: snapshot.eventCursor,
          statusVersion: snapshot.statusVersion,
          status: snapshot.status,
        };
        const frame = `id: ${snapshot.eventCursor}\nevent: ${eventName}\ndata: ${JSON.stringify(signal)}\n\n`;
        if (!enqueue(frame)) return false;
        lastSnapshotVersion = snapshot.statusVersion;
        lastCursor = snapshot.eventCursor;
        return true;
      };

      try {
        enqueue("retry: 3000\n\n");
        while (!stopped && !clientCancelled && !request.signal.aborted && Date.now() - startedAt < MAX_STREAM_AGE_MS) {
          const snapshot = await readRun(actor!, workspaceId, runId);
          if (stopped || clientCancelled || request.signal.aborted) { close(); return; }
          if (!snapshot) { close(); return; }

          const changed = lastSnapshotVersion === null
            || snapshot.statusVersion !== lastSnapshotVersion
            || snapshot.eventCursor !== lastCursor;
          if (changed) {
            if (!emitSignal(snapshot, lastSnapshotVersion === null)) return;
            pollIntervalMs = INITIAL_POLL_INTERVAL_MS;
            if (["succeeded", "incomplete", "failed", "cancelled"].includes(snapshot.status)) { close(); return; }
          } else if (Date.now() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
            if (!enqueue(": keepalive\n\n")) return;
            lastHeartbeatAt = Date.now();
            pollIntervalMs = Math.min(MAX_IDLE_POLL_INTERVAL_MS, pollIntervalMs * 2);
          } else {
            pollIntervalMs = Math.min(MAX_IDLE_POLL_INTERVAL_MS, pollIntervalMs * 2);
          }

          const remainingMs = Math.max(0, MAX_STREAM_AGE_MS - (Date.now() - startedAt));
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => { wakePoll = null; resolve(); }, Math.min(pollIntervalMs, remainingMs));
            wakePoll = () => { clearTimeout(timer); wakePoll = null; resolve(); };
          });
        }
      } catch (error) {
        const requestId = reportApiFailure("run_progress.stream", error);
        enqueue(`event: stream-error\ndata: ${JSON.stringify({ code: "STREAM_TEMPORARILY_UNAVAILABLE", requestId })}\n\n`);
      } finally { close(); }
    },
    cancel() { clientCancelled = true; wakePoll?.(); },
  }, { highWaterMark: 8 });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
      "Content-Encoding": "identity",
    },
  });
}
