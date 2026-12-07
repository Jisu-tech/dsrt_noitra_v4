import { digestJson } from "@noitra/admission";
import { PlanCandidateV1, type PlanCandidateV1 as PlanCandidate } from "@noitra/contracts/v1";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const NodeStatus = z.enum(["pending", "running", "succeeded", "failed", "cancelled"]);

/** A pure snapshot of durable node states. This is not a lease or dispatch permit. */
export const PlanExecutionSnapshotV1 = z.strictObject({
  schemaVersion: z.literal(1),
  planDigest: Digest,
  cancellationRequested: z.boolean(),
  nodes: z.array(z.strictObject({ nodeId: Id, status: NodeStatus })).min(1).max(16),
});

export type PlanExecutionSnapshotV1 = z.infer<typeof PlanExecutionSnapshotV1>;
type FrontierHaltReason = "cancellation_requested" | "required_node_failed" | "required_node_cancelled" | "required_dependency_blocked" | "no_runnable_nodes";
export type PlanFrontierResultV1 =
  | { ok: false; reason: "PLAN_INVALID" | "PLAN_DIGEST_MISMATCH" | "SNAPSHOT_INVALID" | "SNAPSHOT_PLAN_MISMATCH" | "GRAPH_INVALID" | "ACTIVE_CONCURRENCY_EXCEEDED" | "STATE_DEPENDENCY_CONFLICT" }
  | {
      ok: true;
      status: "ready" | "running" | "settled" | "stalled" | "cancelling" | "cancelled";
      readyNodeIds: string[];
      blockedNodeIds: string[];
      runningNodeIds: string[];
      availableSlots: number;
      haltReason?: FrontierHaltReason;
    };

/** Create the exact, stable initial state for a verified plan candidate. */
export function createPlanExecutionSnapshotV1(candidateValue: unknown): PlanExecutionSnapshotV1 | null {
  const candidate = verifiedCandidate(candidateValue);
  if (!candidate) return null;
  return {
    schemaVersion: 1,
    planDigest: candidate.digest,
    cancellationRequested: false,
    nodes: [...candidate.body.nodes].map(({ id }) => ({ nodeId: id, status: "pending" as const }))
      .sort((a, b) => compare(a.nodeId, b.nodeId)),
  };
}

/**
 * Compute a deterministic bounded execution frontier from a plan and an authorized state snapshot.
 * The caller must separately obtain fenced leases and send permits before executing any returned node.
 * A cancellation request is not terminal until no node remains pending or running.
 */
export function computePlanExecutionFrontierV1(
  candidateValue: unknown,
  snapshotValue: unknown,
  maxConcurrentValue: unknown,
): PlanFrontierResultV1 {
  const parsedCandidate = PlanCandidateV1.safeParse(candidateValue);
  if (!parsedCandidate.success) return { ok: false, reason: "PLAN_INVALID" };
  const candidate = parsedCandidate.data;
  if (digestJson(candidate.body) !== candidate.digest) return { ok: false, reason: "PLAN_DIGEST_MISMATCH" };
  const snapshotResult = PlanExecutionSnapshotV1.safeParse(snapshotValue);
  if (!snapshotResult.success) return { ok: false, reason: "SNAPSHOT_INVALID" };
  const snapshot = snapshotResult.data;
  if (snapshot.planDigest !== candidate.digest) return { ok: false, reason: "SNAPSHOT_PLAN_MISMATCH" };
  if (typeof maxConcurrentValue !== "number" || !Number.isInteger(maxConcurrentValue) || maxConcurrentValue < 1 || maxConcurrentValue > 2) {
    return { ok: false, reason: "SNAPSHOT_INVALID" };
  }

  const graphResult = inspectGraph(candidate);
  if (!graphResult) return { ok: false, reason: "GRAPH_INVALID" };
  const planNodes = candidate.body.nodes;
  const expectedIds = planNodes.map((node) => node.id).sort(compare);
  const stateIds = snapshot.nodes.map((node) => node.nodeId);
  if (stateIds.length !== expectedIds.length || new Set(stateIds).size !== stateIds.length
    || [...stateIds].sort(compare).some((id, index) => id !== expectedIds[index])) {
    return { ok: false, reason: "SNAPSHOT_INVALID" };
  }
  const states = new Map(snapshot.nodes.map((node) => [node.nodeId, node.status]));
  if (planNodes.some((node) => {
    const status = states.get(node.id);
    return (status === "running" || status === "succeeded")
      && node.dependsOn.some((dependencyId) => states.get(dependencyId) !== "succeeded");
  })) return { ok: false, reason: "STATE_DEPENDENCY_CONFLICT" };
  const runningNodeIds = planNodes.filter((node) => states.get(node.id) === "running").map((node) => node.id);
  if (runningNodeIds.length > maxConcurrentValue) return { ok: false, reason: "ACTIVE_CONCURRENCY_EXCEEDED" };
  const availableSlots = Math.max(0, maxConcurrentValue - runningNodeIds.length);
  const failedRequired = planNodes.find((node) => node.required && states.get(node.id) === "failed");
  const cancelledRequired = planNodes.find((node) => node.required && states.get(node.id) === "cancelled");
  const blockedNodeIds: string[] = [];
  const impossible = new Set<string>();

  // Plan order is canonical topological order, so an impossible dependency propagates in one pass.
  for (const node of planNodes) {
    if (states.get(node.id) !== "pending") continue;
    const blocked = node.dependsOn.some((dependencyId) => {
      const dependencyState = states.get(dependencyId);
      return dependencyState === "failed" || dependencyState === "cancelled" || impossible.has(dependencyId);
    });
    if (blocked) {
      blockedNodeIds.push(node.id);
      impossible.add(node.id);
    }
  }
  const requiredBlocked = planNodes.some((node) => node.required && impossible.has(node.id));
  let haltReason: FrontierHaltReason | undefined;
  if (snapshot.cancellationRequested) haltReason = "cancellation_requested";
  else if (failedRequired) haltReason = "required_node_failed";
  else if (cancelledRequired) haltReason = "required_node_cancelled";
  else if (requiredBlocked) haltReason = "required_dependency_blocked";

  const terminalStatuses = new Set(["succeeded", "failed", "cancelled"]);
  const settled = planNodes.every((node) => terminalStatuses.has(states.get(node.id) ?? ""));
  let readyNodeIds: string[] = [];
  if (!haltReason && !settled && availableSlots > 0) {
    readyNodeIds = planNodes.filter((node) => states.get(node.id) === "pending"
      && !impossible.has(node.id)
      && node.dependsOn.every((dependencyId) => states.get(dependencyId) === "succeeded"))
      .slice(0, availableSlots).map((node) => node.id);
  }
  const cancellationInFlight = snapshot.cancellationRequested
    && planNodes.some((node) => states.get(node.id) === "pending" || states.get(node.id) === "running");
  const status = snapshot.cancellationRequested ? cancellationInFlight ? "cancelling" : "cancelled"
    : settled ? "settled"
      : readyNodeIds.length > 0 ? "ready"
        : runningNodeIds.length > 0 ? "running" : "stalled";
  if (!haltReason && status === "stalled") haltReason = "no_runnable_nodes";
  return {
    ok: true,
    status,
    readyNodeIds,
    blockedNodeIds,
    runningNodeIds,
    availableSlots,
    ...(haltReason ? { haltReason } : {}),
  };
}

function verifiedCandidate(value: unknown): PlanCandidate | null {
  const parsed = PlanCandidateV1.safeParse(value);
  if (!parsed.success) return null;
  return digestJson(parsed.data.body) === parsed.data.digest ? parsed.data : null;
}

function inspectGraph(candidate: PlanCandidate): boolean {
  const nodes = candidate.body.nodes;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length) return false;
  const complete = new Set<string>();
  for (const node of nodes) {
    const sortedDependencies = [...node.dependsOn].sort(compare);
    if (node.dependsOn.some((id, index) => id !== sortedDependencies[index])) return false;
    if (node.dependsOn.some((id) => !byId.has(id) || id === node.id)) return false;
    const edgeProducers = new Set<string>();
    for (const input of node.inputs) {
      if (input.kind !== "edge") continue;
      const producer = byId.get(input.producerId);
      if (!producer || !node.dependsOn.includes(input.producerId)
        || !producer.outputs.some((output) => output.port === input.port && output.schemaRef === input.schemaRef)) return false;
      edgeProducers.add(input.producerId);
    }
    if (edgeProducers.size !== node.dependsOn.length || node.dependsOn.some((id) => !edgeProducers.has(id))) return false;
    if (node.dependsOn.some((id) => !complete.has(id))) return false;
    complete.add(node.id);
  }
  const finalDeliverables = new Set<string>();
  let previousFinalKey: string | undefined;
  for (const finalPort of candidate.body.finalPorts) {
    const node = byId.get(finalPort.nodeId);
    const finalKey = `${finalPort.deliverableId}\u0000${finalPort.nodeId}\u0000${finalPort.port}`;
    if (!node || finalDeliverables.has(finalPort.deliverableId)
      || !node.deliverableIds.includes(finalPort.deliverableId)
      || !node.outputs.some((output) => output.port === finalPort.port)
      || previousFinalKey !== undefined && compare(previousFinalKey, finalKey) >= 0) return false;
    finalDeliverables.add(finalPort.deliverableId);
    previousFinalKey = finalKey;
  }

  const checksByGate = new Map(candidate.body.mandatoryChecks.map((check) => [check.gateId, check]));
  if (checksByGate.size !== candidate.body.mandatoryChecks.length) return false;
  for (let index = 1; index < candidate.body.mandatoryChecks.length; index += 1) {
    if (compare(candidate.body.mandatoryChecks[index - 1]!.gateId, candidate.body.mandatoryChecks[index]!.gateId) >= 0) return false;
  }
  for (const check of candidate.body.mandatoryChecks) {
    const verifier = byId.get(check.nodeId);
    const sortedTargets = [...check.targetIds].sort(compare);
    if (!verifier || verifier.kind !== "verify" || !verifier.required
      || !verifier.requiredGateIds.includes(check.gateId) || check.targetIds.length === 0
      || check.targetIds.some((targetId, index) => targetId !== sortedTargets[index])
      || check.targetIds.some((targetId) => targetId === check.nodeId || !verifier.dependsOn.includes(targetId))) return false;
  }
  for (const node of nodes) {
    if (node.requiredGateIds.some((gateId) => checksByGate.get(gateId)?.nodeId !== node.id)) return false;
  }
  return true;
}

function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
