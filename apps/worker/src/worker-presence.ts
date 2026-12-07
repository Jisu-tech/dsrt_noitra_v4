import type { Pool } from "pg";
import { z } from "zod";

const HEARTBEAT_INTERVAL_MS = 15_000;
const WorkerHeartbeatReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), workerId: z.uuid(), heartbeatAtUtc: z.iso.datetime({ offset: true }),
  leaseSeconds: z.literal(45),
});
const WorkerReleaseReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), workerId: z.uuid(), released: z.boolean(),
});

/** Register liveness before the worker reports ready; stale rows expire by time even after a crash. */
export async function startWorkerPresenceHeartbeatV1(input: {
  pool: Pool;
  workerId: string;
}): Promise<() => Promise<void>> {
  if (!z.uuid().safeParse(input.workerId).success) throw new Error("WORKER_PRESENCE_ID_INVALID");
  let stopped = false;
  let pending: Promise<void> | null = null;

  const heartbeat = async (): Promise<void> => {
    const result = await input.pool.query<{ receipt: unknown }>(
      "select private.heartbeat_worker_presence_v1($1::uuid) as receipt", [input.workerId],
    );
    const receipt = WorkerHeartbeatReceiptV1.safeParse(result.rows[0]?.receipt);
    if (!receipt.success || receipt.data.workerId !== input.workerId) {
      throw new Error("WORKER_PRESENCE_HEARTBEAT_RECEIPT_INVALID");
    }
  };

  await heartbeat();
  const timer = setInterval(() => {
    if (stopped || pending) return;
    pending = heartbeat().catch((error: unknown) => {
      const code = error && typeof error === "object" && "code" in error
        && typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
      console.error(JSON.stringify({ level: "error", event: "worker_presence_heartbeat_failed",
        errorType: error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name)
          ? error.name : "UnknownError", ...(code ? { databaseCode: code } : {}) }));
    }).finally(() => { pending = null; });
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref?.();

  return async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await pending;
    const result = await input.pool.query<{ receipt: unknown }>(
      "select private.release_worker_presence_v1($1::uuid) as receipt", [input.workerId],
    );
    const receipt = WorkerReleaseReceiptV1.safeParse(result.rows[0]?.receipt);
    if (!receipt.success || receipt.data.workerId !== input.workerId) {
      throw new Error("WORKER_PRESENCE_RELEASE_RECEIPT_INVALID");
    }
  };
}
