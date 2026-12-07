import type { Pool } from "pg";
import { RoutingJobClaimV1, WorkByokBaselineRoutingJobClaimV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const RenewedLeaseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  routingJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  leaseUntilUtc: z.iso.datetime(),
});
const AnyRoutingClaimV1 = z.union([RoutingJobClaimV1, WorkByokBaselineRoutingJobClaimV1]);

/** Renew exactly the currently held routing fence. A stale worker cannot revive an expired lease. */
export async function renewRoutingJobLeaseV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  leaseSeconds?: number;
}): Promise<string> {
  const claim = AnyRoutingClaimV1.safeParse(input.claim);
  const leaseSeconds = input.leaseSeconds ?? 120;
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 300) {
    throw new Error("ROUTING_LEASE_RENEWAL_INPUT_INVALID");
  }
  const result = await input.pool.query<{ lease: unknown }>(
    "select private.renew_routing_job_lease($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::integer) as lease",
    [input.workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence, leaseSeconds],
  );
  const lease = RenewedLeaseV1.safeParse(result.rows[0]?.lease);
  if (!lease.success || lease.data.workspaceId !== claim.data.workspaceId
    || lease.data.routingJobId !== claim.data.routingJobId || lease.data.leaseFence !== claim.data.leaseFence) {
    throw new Error("ROUTING_LEASE_RENEWAL_RECEIPT_INVALID");
  }
  return lease.data.leaseUntilUtc;
}

export type RoutingLeaseHeartbeatV1 = {
  signal: AbortSignal;
  assertCurrent(): void;
  stop(): Promise<void>;
};

/** Keep a long-running route build fenced and expose lease loss to abort-aware work. */
export function startRoutingLeaseHeartbeatV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  leaseSeconds?: number;
}): RoutingLeaseHeartbeatV1 {
  const leaseSeconds = input.leaseSeconds ?? 120;
  if (!AnyRoutingClaimV1.safeParse(input.claim).success || !z.uuid().safeParse(input.workerId).success
    || !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 300) {
    throw new Error("ROUTING_LEASE_HEARTBEAT_INPUT_INVALID");
  }
  const intervalMs = Math.floor(leaseSeconds * 1000 / 3);
  const controller = new AbortController();
  let lost: unknown = null;
  let pending: Promise<void> | null = null;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || pending || controller.signal.aborted) return;
    pending = renewRoutingJobLeaseV1(input).then(() => undefined).catch((error: unknown) => {
      lost = error;
      controller.abort(error);
    }).finally(() => { pending = null; });
  }, intervalMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    assertCurrent() {
      if (lost !== null || controller.signal.aborted) throw new Error("ROUTING_LEASE_LOST");
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await pending;
    },
  };
}
