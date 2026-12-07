import { digestJson } from "@noitra/admission";
import {
  RepairImpactInputV1,
  RepairImpactResultV1,
  type RepairImpactResult,
} from "@noitra/contracts/v1";

/** Compute the exact downstream invalidation closure. It makes no artifact-reuse or release claim. */
export function computeRepairImpactV1(inputValue: unknown): RepairImpactResult {
  const parsed = RepairImpactInputV1.safeParse(inputValue);
  if (!parsed.success) return unavailable("INPUT_INVALID");
  const { predecessorPlan, targetNodeIds } = parsed.data;
  if (digestJson(predecessorPlan.body) !== predecessorPlan.digest) return unavailable("PLAN_INTEGRITY_INVALID");
  if (!validPlanGraph(predecessorPlan.body)) return unavailable("PLAN_GRAPH_INVALID");

  const nodes = predecessorPlan.body.nodes;
  const nodeIds = new Set(nodes.map((node) => node.id));
  if (targetNodeIds.some((id) => !nodeIds.has(id))) return unavailable("TARGET_NODE_INVALID");

  const affected = new Set(targetNodeIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (!affected.has(node.id) && node.dependsOn.some((dependency) => affected.has(dependency))) {
        affected.add(node.id);
        changed = true;
      }
    }
  }

  const invalidatedGates = new Set<string>();
  for (const node of nodes) if (affected.has(node.id)) {
    for (const gateId of node.requiredGateIds) invalidatedGates.add(gateId);
  }
  for (const check of predecessorPlan.body.mandatoryChecks) {
    if (affected.has(check.nodeId) || check.targetIds.some((nodeId) => affected.has(nodeId))) invalidatedGates.add(check.gateId);
  }

  const body = {
    schemaVersion: 1 as const,
    status: "computed" as const,
    interpretation: "invalidation_closure_only" as const,
    predecessorPlanDigest: predecessorPlan.digest,
    targetNodeIds,
    affectedNodeIds: [...affected].sort(),
    invalidatedGateIds: [...invalidatedGates].sort(),
  };
  const result = RepairImpactResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : unavailable("PLAN_GRAPH_INVALID");
}

/** Replay and verify the deterministic closure result from the exact predecessor plan and target nodes. */
export function verifyRepairImpactV1(inputValue: unknown, resultValue: unknown): boolean {
  const result = RepairImpactResultV1.safeParse(resultValue);
  if (!result.success || result.data.status !== "computed") return false;
  const { digest, ...body } = result.data;
  if (digestJson(body) !== digest) return false;
  const replayed = computeRepairImpactV1(inputValue);
  return replayed.status === "computed" && replayed.digest === digest;
}

function validPlanGraph(body: (typeof RepairImpactInputV1) ["_output"]["predecessorPlan"]["body"]): boolean {
  const nodes = body.nodes;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  if (nodeById.size !== nodes.length) return false;
  const indegree = new Map(nodes.map((node) => [node.id, node.dependsOn.length]));
  const outgoing = new Map(nodes.map((node) => [node.id, [] as string[]]));
  for (const node of nodes) {
    if (new Set(node.dependsOn).size !== node.dependsOn.length
      || node.dependsOn.some((dependency) => dependency === node.id || !nodeById.has(dependency))) return false;
    for (const dependency of node.dependsOn) outgoing.get(dependency)!.push(node.id);
  }
  const ready = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id).sort();
  let visited = 0;
  while (ready.length > 0) {
    const id = ready.shift()!;
    visited += 1;
    for (const consumer of outgoing.get(id)!.sort()) {
      const degree = indegree.get(consumer)! - 1;
      indegree.set(consumer, degree);
      if (degree === 0) { ready.push(consumer); ready.sort(); }
    }
  }
  if (visited !== nodes.length) return false;
  if (body.finalPorts.some((port) => !nodeById.has(port.nodeId))) return false;
  return body.mandatoryChecks.every((check) => nodeById.has(check.nodeId)
    && check.targetIds.every((nodeId) => nodeById.has(nodeId)));
}

function unavailable(reason: Extract<RepairImpactResult, { status: "unavailable" }> ["reason"]): RepairImpactResult {
  return { schemaVersion: 1, status: "unavailable", reason };
}
