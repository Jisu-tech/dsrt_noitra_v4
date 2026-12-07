import { randomUUID } from "node:crypto";
import { RoutingJobClaimV1 } from "@noitra/contracts/v1";
import {
  buildPersistCalibratedRouteSelectionCommandV2,
  createCalibratedRouteBindingV2,
} from "@noitra/planning";
import type { Pool } from "pg";
import { z } from "zod";
import { persistCalibratedRouteSelectionV2 } from "./calibrated-route-persistence.js";
import type { VerifiedRoutingContextV1 } from "./routing-input.js";
import type { RoutingSearchV2Result } from "./routing-search-v2.js";

const CalibratedDecisionV2 = z.strictObject({
  schemaVersion: z.literal(2),
  routeInput: z.unknown(),
  routeDecision: z.strictObject({
    status: z.enum(["selected", "selected_approximate", "blocked"]),
    assignments: z.array(z.object({ nodeId: z.string(), optionId: z.string() }).passthrough()).max(16),
  }).passthrough(),
}).passthrough();

/** Persist one verified calibrated search result through the atomic V2 RPC. */
export async function persistRoutingSearchV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  routing: VerifiedRoutingContextV1;
  search: RoutingSearchV2Result;
}): Promise<{ routeDecisionId: string; receipt: unknown }> {
  const claim = RoutingJobClaimV1.safeParse(input.claim);
  const search = input.search;
  if (!claim.success || !z.uuid().safeParse(input.workerId).success || !search.ok
    || input.routing.job.routingJobId !== claim.data.routingJobId
    || input.routing.job.fence !== claim.data.leaseFence) {
    throw new Error("ROUTING_PERSISTENCE_SCOPE_INVALID");
  }
  if (!search.ok) throw new Error("ROUTING_SEARCH_RESULT_NOT_PERSISTABLE");
  const planCandidate = input.routing.candidates.find((candidate) => candidate.candidateId === search.planCandidateId);
  if (!planCandidate || planCandidate.digest !== search.planCandidateDigest) {
    throw new Error("ROUTING_PLAN_CANDIDATE_SCOPE_MISMATCH");
  }
  const decision = CalibratedDecisionV2.safeParse(search.decision);
  if (!decision.success || decision.data.routeInput === null || typeof decision.data.routeInput !== "object") {
    throw new Error("ROUTING_CALIBRATED_DECISION_INVALID");
  }

  const routeDecisionId = randomUUID();
  let calibratedBinding: unknown;
  let routeBindingId: string | undefined;
  if (decision.data.routeDecision.status !== "blocked") {
    const routeInput = decision.data.routeInput as Record<string, unknown>;
    const routes = Array.isArray(routeInput.routes) ? routeInput.routes : null;
    const evaluatedAtUtc = typeof routeInput.evaluatedAtUtc === "string" ? routeInput.evaluatedAtUtc : null;
    if (!routes || !evaluatedAtUtc || !Number.isFinite(Date.parse(evaluatedAtUtc))) {
      throw new Error("ROUTING_SELECTED_INPUT_INVALID");
    }
    const selectedOptions = decision.data.routeDecision.assignments.map((assignment) =>
      routes.find((route) => route && typeof route === "object" && !Array.isArray(route)
        && (route as Record<string, unknown>).optionId === assignment.optionId));
    if (selectedOptions.length === 0 || selectedOptions.some((option) => !option || typeof option !== "object" || Array.isArray(option))) {
      throw new Error("ROUTING_SELECTED_OPTIONS_INVALID");
    }

    const allocationKeys = new Set<string>();
    const nodeDeadlines: Array<{ nodeId: string; deadlineUtc: string }> = [];
    for (let index = 0; index < selectedOptions.length; index += 1) {
      const option = selectedOptions[index] as Record<string, unknown>;
      const assignment = decision.data.routeDecision.assignments[index]!;
      if (option.nodeId !== assignment.nodeId || !Array.isArray(option.costLines)
        || !Number.isSafeInteger(option.maxWallMsPerAttempt) || !Number.isSafeInteger(option.attemptMax)
        || (option.maxWallMsPerAttempt as number) < 1 || (option.attemptMax as number) < 1) {
        throw new Error("ROUTING_SELECTED_OPTION_SCOPE_INVALID");
      }
      for (const line of option.costLines) {
        if (!line || typeof line !== "object" || Array.isArray(line)) throw new Error("ROUTING_SELECTED_COST_LINE_INVALID");
        const value = line as Record<string, unknown>;
        if (typeof value.accountRef !== "string" || typeof value.resource !== "string" || typeof value.windowRef !== "string"
          || typeof value.upper !== "string" || !/^[1-9][0-9]{0,23}$/.test(value.upper)) {
          throw new Error("ROUTING_SELECTED_COST_LINE_INVALID");
        }
        allocationKeys.add(`${value.accountRef}\0${value.resource}\0${value.windowRef}`);
      }
      const durationMs = BigInt(option.maxWallMsPerAttempt as number) * BigInt(option.attemptMax as number);
      const deadlineMs = BigInt(Date.parse(evaluatedAtUtc)) + durationMs;
      if (deadlineMs > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ROUTING_NODE_DEADLINE_OVERFLOW");
      nodeDeadlines.push({ nodeId: assignment.nodeId, deadlineUtc: new Date(Number(deadlineMs)).toISOString() });
    }

    const allocationIds = [...allocationKeys].sort(ascii).map((key) => {
      const [accountRef, resource, windowRef] = key.split("\0");
      if (!accountRef || !resource || !windowRef) throw new Error("ROUTING_ALLOCATION_KEY_INVALID");
      return { accountRef, resource, windowRef, allocationId: randomUUID() };
    });
    routeBindingId = randomUUID();
    calibratedBinding = createCalibratedRouteBindingV2({
      decision: search.decision,
      searchInput: search.calibratedSearchInput,
      construction: {
        stageGeneration: claim.data.stageGeneration,
        allocationIds,
        nodeDeadlines: nodeDeadlines.sort((left, right) => ascii(left.nodeId, right.nodeId)),
      },
    }) ?? undefined;
    if (!calibratedBinding) throw new Error("ROUTING_BINDING_CONSTRUCTION_FAILED");
  }

  const command = buildPersistCalibratedRouteSelectionCommandV2({
    routeDecisionId,
    ...(routeBindingId ? { routeBindingId } : {}),
    identity: {
      workspaceId: claim.data.workspaceId,
      runId: claim.data.runId,
      laneId: claim.data.laneId,
      routingJobId: claim.data.routingJobId,
      planDecisionId: claim.data.planDecisionId,
      planCandidateId: planCandidate.candidateId,
      stageGeneration: claim.data.stageGeneration,
    },
    routeProfile: input.routing.routeProfile,
    searchInput: search.calibratedSearchInput,
    calibratedDecision: search.decision,
    ...(calibratedBinding ? { calibratedBinding } : {}),
  });
  if (!command) throw new Error("ROUTING_PERSISTENCE_COMMAND_INVALID");

  const receipt = await persistCalibratedRouteSelectionV2({
    query: (sql, values) => input.pool.query<{ receipt?: unknown }>(sql, [...values]),
    workerId: input.workerId,
    workspaceId: claim.data.workspaceId,
    routingJobId: claim.data.routingJobId,
    leaseFence: claim.data.leaseFence,
    command,
  });
  return { routeDecisionId, receipt };
}

function ascii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
