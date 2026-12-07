import type { Pool } from "pg";
import { ExecutionNodeRouteJobClaimV1, renewExecutionNodeRouteJobV1 } from "./execution-node-queue.js";
import { z } from "zod";

export type ExecutionNodeRouteLeaseHeartbeatV1 = {
  signal: AbortSignal;
  assertCurrent(): void;
  stop(): Promise<void>;
};

/** Keep route-job preparation fenced; lease loss aborts dependent work. */
export function startExecutionNodeRouteLeaseHeartbeatV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  leaseSeconds?: number;
}): ExecutionNodeRouteLeaseHeartbeatV1 {
  const claim = ExecutionNodeRouteJobClaimV1.safeParse(input.claim);
  const leaseSeconds = input.leaseSeconds ?? 120;
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 300) {
    throw new Error("EXECUTION_NODE_ROUTE_HEARTBEAT_INPUT_INVALID");
  }

  const controller = new AbortController();
  const intervalMs = Math.floor(leaseSeconds * 1_000 / 3);
  let lost: unknown = null;
  let pending: Promise<void> | null = null;
  let stopped = false;
  const query = async (sql: string, values: readonly unknown[]) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ lease?: unknown }> };
  };
  const timer = setInterval(() => {
    if (stopped || pending || controller.signal.aborted) return;
    pending = renewExecutionNodeRouteJobV1({ query, workerId: input.workerId,
      claim: claim.data, leaseSeconds }).then(() => undefined).catch((error: unknown) => {
      lost = error;
      controller.abort(error);
    }).finally(() => { pending = null; });
  }, intervalMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    assertCurrent() {
      if (lost !== null || controller.signal.aborted) throw new Error("EXECUTION_NODE_ROUTE_LEASE_LOST");
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await pending;
    },
  };
}
