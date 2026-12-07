import type { Pool } from "pg";
import { RoutingJobClaimV1 } from "@noitra/contracts/v1";
import { z } from "zod";
import { persistRoutingSearchV2 } from "./routing-persistence-v2.js";
import { buildRoutingJobSearchV2 } from "./routing-job-runner-v2.js";
import { startRoutingLeaseHeartbeatV1 } from "./routing-lease.js";
import { claimWorkByokBaselineRoutingJobV1 } from "./work-byok-baseline-routing-claim.js";
import { readWorkByokBaselineRoutingSourceV1 } from "./work-byok-baseline-routing-source-v1.js";
import { prepareWorkByokBaselineRouteRequestV1 } from "./work-byok-baseline-route-request-v1.js";
import { readWorkByokBaselineEconomicsSourceV1 } from "./work-byok-baseline-economics-source-v1.js";
import { buildWorkByokBaselineRouteDecisionV1 } from "./work-byok-baseline-route-decision-v1.js";
import { persistWorkByokBaselineRouteSelectionV1 } from "./work-byok-baseline-route-persistence-v1.js";

const FailureReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  routingJobId: z.uuid(),
  state: z.literal("failed"),
  replayed: z.boolean(),
});

/** Claim and persist at most one complete routing decision. Provider dispatch is separate. */
export async function processOneRoutingJobV2(pool: Pool, workerId: string): Promise<boolean> {
  const reaped = await pool.query<{ count: number }>("select private.reap_expired_routing_jobs($1::integer) as count", [50]);
  if (!Number.isSafeInteger(reaped.rows[0]?.count) || reaped.rows[0]!.count < 0) {
    throw new Error("ROUTING_REAPER_RECEIPT_INVALID");
  }
  // Plan-free BYOK Work routing has its own strict claim/source/decision contract.
  // Give it priority so an unconsumed raw lane cannot be starved by plan search.
  const baselineClaim = await claimWorkByokBaselineRoutingJobV1({ pool, workerId, leaseSeconds: 120 });
  if (baselineClaim) {
    await processWorkByokBaselineRoutingJobV1(pool, workerId, baselineClaim);
    return true;
  }
  const claimed = await pool.query<{ job: unknown }>(
    "select private.claim_routing_job($1::uuid,$2::integer) as job", [workerId, 120],
  );
  const rawClaim = claimed.rows[0]?.job;
  if (rawClaim === null || rawClaim === undefined) return false;
  const claim = RoutingJobClaimV1.safeParse(rawClaim);
  if (!claim.success) throw new Error("ROUTING_CLAIM_INVALID");

  const heartbeat = startRoutingLeaseHeartbeatV1({ pool, workerId, claim: claim.data, leaseSeconds: 120 });
  try {
    const built = await buildRoutingJobSearchV2({ pool, workerId, claim: claim.data, heartbeat });
    heartbeat.assertCurrent();
    const persisted = await persistRoutingSearchV2({
      pool, workerId, claim: claim.data,
      routing: built.routing,
      search: built.search,
    });
    heartbeat.assertCurrent();
    console.info(JSON.stringify({ level: "info", event: "routing_decision_persisted",
      routingJobId: claim.data.routingJobId, runId: claim.data.runId,
      evaluatedCandidateCount: built.evaluatedCandidateCount, routeDecisionId: persisted.routeDecisionId }));
    return true;
  } catch (error) {
    if (!heartbeat.signal.aborted && claim.data.attempt >= 2) {
      const failed = await pool.query<{ receipt: unknown }>(
        "select private.fail_routing_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text) as receipt",
        [workerId, claim.data.workspaceId, claim.data.routingJobId, claim.data.leaseFence,
          "ROUTING_PROCESSING_EXHAUSTED"],
      );
      const receipt = FailureReceiptV1.safeParse(failed.rows[0]?.receipt);
      if (!receipt.success || receipt.data.routingJobId !== claim.data.routingJobId) {
        throw new Error("ROUTING_FAILURE_RECEIPT_INVALID");
      }
    }
    console.error(JSON.stringify({ level: "error", event: "routing_attempt_unavailable",
      routingJobId: claim.data.routingJobId, runId: claim.data.runId,
      attempt: claim.data.attempt, code: stableErrorCode(error) }));
    return true;
  } finally {
    await heartbeat.stop();
  }
}

async function processWorkByokBaselineRoutingJobV1(
  pool: Pool,
  workerId: string,
  claim: NonNullable<Awaited<ReturnType<typeof claimWorkByokBaselineRoutingJobV1>>>,
): Promise<void> {
  const heartbeat = startRoutingLeaseHeartbeatV1({ pool, workerId, claim, leaseSeconds: 120 });
  try {
    const source = await readWorkByokBaselineRoutingSourceV1({ pool, workerId, claim });
    heartbeat.assertCurrent();
    const request = await prepareWorkByokBaselineRouteRequestV1({ pool, workerId, claim, source });
    heartbeat.assertCurrent();
    const economicsSource = await readWorkByokBaselineEconomicsSourceV1({ pool, workerId, claim, source });
    heartbeat.assertCurrent();
    const decision = buildWorkByokBaselineRouteDecisionV1({
      workerId,
      claim,
      source,
      request,
      economicsSource,
    });
    heartbeat.assertCurrent();
    const persisted = await persistWorkByokBaselineRouteSelectionV1({
      pool,
      workerId,
      workspaceId: claim.workspaceId,
      routingJobId: claim.routingJobId,
      leaseFence: claim.leaseFence,
      command: decision.command,
    });
    heartbeat.assertCurrent();
    console.info(JSON.stringify({
      level: "info",
      event: "work_byok_baseline_route_persisted",
      routingJobId: claim.routingJobId,
      runId: claim.runId,
      routeDecisionId: persisted.routeDecisionId,
      routeBindingId: persisted.routeBindingId,
    }));
  } catch (error) {
    if (!heartbeat.signal.aborted && claim.attempt >= 2) {
      const failed = await pool.query<{ receipt: unknown }>(
        "select private.fail_routing_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text) as receipt",
        [workerId, claim.workspaceId, claim.routingJobId, claim.leaseFence, "ROUTING_PROCESSING_EXHAUSTED"],
      );
      const receipt = FailureReceiptV1.safeParse(failed.rows[0]?.receipt);
      if (!receipt.success || receipt.data.routingJobId !== claim.routingJobId) {
        throw new Error("ROUTING_FAILURE_RECEIPT_INVALID");
      }
    }
    console.error(JSON.stringify({
      level: "error",
      event: "work_byok_baseline_routing_attempt_unavailable",
      routingJobId: claim.routingJobId,
      runId: claim.runId,
      attempt: claim.attempt,
      code: stableErrorCode(error),
    }));
  } finally {
    await heartbeat.stop();
  }
}

function stableErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,95}$/.test(message) ? message : "ROUTING_WORKER_ERROR";
}
