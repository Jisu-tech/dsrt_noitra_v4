import type { Pool } from "pg";
import { z } from "zod";
import { readRoutingCatalogSourcesV1 } from "./routing-catalog-source.js";
import { readVerifiedRoutingContextV1 } from "./routing-input.js";
import { readRoutingTaskEvidenceV1 } from "./routing-task-evidence.js";
import { buildRoutingSearchV2, type RoutingSearchV2Result } from "./routing-search-v2.js";
import type { RoutingLeaseHeartbeatV1 } from "./routing-lease.js";
import type { VerifiedRoutingContextV1 } from "./routing-input.js";

const DecisionSummaryV2 = z.object({
  routeDecision: z.object({
    status: z.enum(["selected", "selected_approximate", "blocked"]),
    upperBoundUsdMicros: z.string().regex(/^(0|[1-9][0-9]{0,23})$/).nullable(),
    wallUpperMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }).passthrough(),
}).passthrough();

/** Search every plan alternative under one lease, then choose by conservative cost. */
export async function buildRoutingJobSearchV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  heartbeat: RoutingLeaseHeartbeatV1;
}): Promise<{ search: Extract<RoutingSearchV2Result, { ok: true }>;
  evaluatedCandidateCount: number; routing: VerifiedRoutingContextV1 }> {
  input.heartbeat.assertCurrent();
  const routing = await readVerifiedRoutingContextV1({ pool: input.pool, workerId: input.workerId, claim: input.claim });
  input.heartbeat.assertCurrent();
  const evidence = await readRoutingTaskEvidenceV1({
    pool: input.pool, workerId: input.workerId, claim: input.claim, routing, signal: input.heartbeat.signal,
  });
  input.heartbeat.assertCurrent();
  if (routing.candidates.length === 0) throw new Error("ROUTING_PLAN_HAS_NO_CANDIDATES");

  const clock = await input.pool.query<{ now_utc: Date | string }>("select clock_timestamp() as now_utc");
  const observedNow = clock.rows[0]?.now_utc;
  const evaluatedAtUtc = observedNow instanceof Date ? observedNow.toISOString() : observedNow;
  if (typeof evaluatedAtUtc !== "string" || !z.iso.datetime().safeParse(evaluatedAtUtc).success) {
    throw new Error("ROUTING_DATABASE_CLOCK_INVALID");
  }

  const searches: Array<Extract<RoutingSearchV2Result, { ok: true }>> = [];
  const candidates = [...routing.candidates].sort((left, right) => ascii(left.digest, right.digest));
  for (const candidate of candidates) {
    input.heartbeat.assertCurrent();
    const source = await readRoutingCatalogSourcesV1({
      pool: input.pool, workerId: input.workerId, claim: input.claim, routing, candidateId: candidate.candidateId,
    });
    input.heartbeat.assertCurrent();
    const planWallLimit = candidate.resourceUpperBound.maxWallMs;
    const approvedWallLimit = routing.routeProfile.routePolicy.maxWallMs;
    if (!Number.isSafeInteger(planWallLimit) || planWallLimit < 1
      || !Number.isSafeInteger(approvedWallLimit) || approvedWallLimit < 1) {
      throw new Error("ROUTING_WALL_LIMIT_INVALID");
    }
    const deadlineDurationMs = Math.min(planWallLimit, approvedWallLimit);
    const deadlineMs = BigInt(Date.parse(evaluatedAtUtc)) + BigInt(deadlineDurationMs);
    if (deadlineMs > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ROUTING_DISPATCH_DEADLINE_OVERFLOW");
    const result = await buildRoutingSearchV2({
      pool: input.pool,
      workerId: input.workerId,
      claim: input.claim,
      routing,
      evidence,
      source,
      evaluatedAtUtc,
      dispatchDeadlineUtc: new Date(Number(deadlineMs)).toISOString(),
      signal: input.heartbeat.signal,
    });
    input.heartbeat.assertCurrent();
    if (!result.ok) throw new Error(`ROUTING_SEARCH_${result.reason}`);
    searches.push(result);
  }

  const selected = searches.filter((result) => {
    const summary = DecisionSummaryV2.safeParse(result.decision);
    if (!summary.success) throw new Error("ROUTING_SEARCH_DECISION_INVALID");
    return summary.data.routeDecision.status !== "blocked";
  }).sort(compareSelectedResults);
  const chosen = selected[0] ?? searches[0];
  if (!chosen) throw new Error("ROUTING_SEARCH_RESULT_MISSING");
  return { search: chosen, evaluatedCandidateCount: searches.length, routing };
}

function compareSelectedResults(
  left: Extract<RoutingSearchV2Result, { ok: true }>,
  right: Extract<RoutingSearchV2Result, { ok: true }>,
): number {
  const a = DecisionSummaryV2.parse(left.decision).routeDecision;
  const b = DecisionSummaryV2.parse(right.decision).routeDecision;
  if (a.upperBoundUsdMicros === null || b.upperBoundUsdMicros === null) {
    throw new Error("ROUTING_SELECTED_COST_BOUND_MISSING");
  }
  const costA = BigInt(a.upperBoundUsdMicros);
  const costB = BigInt(b.upperBoundUsdMicros);
  if (costA !== costB) return costA < costB ? -1 : 1;
  if (a.wallUpperMs !== b.wallUpperMs) return a.wallUpperMs < b.wallUpperMs ? -1 : 1;
  return ascii(left.planCandidateDigest, right.planCandidateDigest);
}

function ascii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
