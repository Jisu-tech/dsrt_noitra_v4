import { digestJson } from "@noitra/admission";
import {
  RepairRecipeSelectionInputV1,
  RepairRecipeSelectionResultV1,
  type RepairRecipeManifest,
  type RepairRecipeSelectionResult,
} from "@noitra/contracts/v1";
import { computeRepairImpactV1 } from "./impact.js";

const MAX_STRATEGY_EXPANSIONS = 8_192;

interface RecipeChoice {
  targetNodeId: string;
  defectIds: string[];
  recipe: RepairRecipeManifest;
  affectedNodeIds: string[];
  invalidatedGateIds: string[];
  affectedDeliverableCount: number;
}

interface Strategy {
  actions: RecipeChoice[];
  obligationIds: Set<string>;
  costMicros: bigint;
  costByDimension: Map<string, bigint>;
  wallMs: number;
  modelSends: number;
}

/** Select a bounded composition of closed recipes for exact N4-09 defects; never dispatches the operations. */
export function selectRepairRecipeV1(inputValue: unknown): RepairRecipeSelectionResult {
  const parsed = RepairRecipeSelectionInputV1.safeParse(inputValue);
  if (!parsed.success) return unavailable("INPUT_INVALID");
  const input = parsed.data;
  if (input.lane === "raw") return unavailable("RAW_INELIGIBLE");

  const lane = input.lane;
  const expectedLane = input.mode === "war_soul" ? "soul" : "noitra";
  if (lane !== expectedLane || input.predecessorPlan.body.lane !== lane
    || input.predecessorPlan.body.mode !== input.mode) return unavailable("MODE_LANE_MISMATCH");
  if (digestJson(input.catalog.body) !== input.catalog.digest) return unavailable("CATALOG_INTEGRITY_INVALID");
  if (digestJson(input.predecessorPlan.body) !== input.predecessorPlan.digest) return unavailable("PLAN_INTEGRITY_INVALID");
  if (digestJson(input.evaluation.body) !== input.evaluation.digest) return unavailable("EVALUATION_INTEGRITY_INVALID");
  if (input.evaluation.body.recommendation !== "repair_candidate") return unavailable("EVALUATION_NOT_REPAIR_CANDIDATE");
  if (input.evaluation.body.intakeDigest !== input.predecessorPlan.body.intakeDigest
    || input.evaluation.body.scopeDigest !== input.predecessorPlan.body.scopeDigest
    || input.evaluation.body.subjectManifestDigest !== input.subjectManifestDigest) return unavailable("EVALUATION_INTEGRITY_INVALID");

  const conditions = input.currentConditions;
  if (conditions.cancelled) return unavailable("CANCELLED");
  if (!conditions.policyAllowsRepair || !conditions.authorizationCurrent || !conditions.originalModePinsPreserved) return unavailable("POLICY_BLOCKED");
  if (!conditions.scopeResolved) return unavailable("SCOPE_UNAVAILABLE");
  if (!conditions.effectsResolved || input.budgetEvidence.unresolvedPotentialDispatch) return unavailable("EFFECT_UNRESOLVED");
  if (!conditions.roundAvailable) return unavailable("ROUND_EXHAUSTED");
  if (!conditions.completionBoundsProven || !input.budgetEvidence.capacityComplete) return unavailable("BUDGET_OR_DEADLINE_INELIGIBLE");
  if (!conditions.verifierAvailable) return unavailable("VERIFY_UNAVAILABLE");
  if (!conditions.candidateBytesAvailable) return unavailable("TARGET_ARTIFACT_INVALID");

  const defectsById = new Map(input.evaluation.body.defects.map((defect) => [defect.defectId, defect]));
  const artifactsByNode = new Map(input.subjectArtifacts.map((artifact) => [artifact.nodeId, artifact.artifactDigest]));
  const targetDefects = input.targetDefectIds.map((id) => defectsById.get(id));
  if (targetDefects.some((defect) => !defect || !["local_transform", "targeted_recompute"].includes(defect.repairClass))) {
    return unavailable("TARGET_DEFECT_INVALID");
  }
  const actionableDefects = targetDefects as NonNullable<(typeof targetDefects)[number]>[];
  if (actionableDefects.some((defect) => !defect.targetNodeId || !artifactsByNode.has(defect.targetNodeId)
    || artifactsByNode.get(defect.targetNodeId) !== defect.targetArtifactDigest)) return unavailable("TARGET_ARTIFACT_INVALID");

  const defectsByNode = new Map<string, typeof actionableDefects>();
  for (const defect of actionableDefects) {
    const nodeId = defect.targetNodeId!;
    const group = defectsByNode.get(nodeId) ?? [];
    group.push(defect);
    defectsByNode.set(nodeId, group);
  }
  const targetNodeIds = [...defectsByNode.keys()].sort();
  const globalImpact = computeRepairImpactV1({ schemaVersion: 1, predecessorPlan: input.predecessorPlan, targetNodeIds });
  if (globalImpact.status !== "computed") return unavailable("PLAN_INTEGRITY_INVALID");

  const nodeById = new Map(input.predecessorPlan.body.nodes.map((node) => [node.id, node]));
  const affected = new Set(globalImpact.affectedNodeIds);
  const affectedDeliverables = new Set(input.predecessorPlan.body.finalPorts
    .filter((port) => affected.has(port.nodeId) && nodeById.get(port.nodeId)?.required)
    .map((port) => port.deliverableId));
  if (affectedDeliverables.size === 0) return unavailable("NO_ELIGIBLE_RECIPE");

  const trustedOperations = new Set(input.trustedOperationIds);
  const provenProofKinds = new Set(input.provenProofKinds);
  const candidateGroups = new Map<string, RecipeChoice[]>();
  for (const targetNodeId of targetNodeIds) {
    const nodeDefects = defectsByNode.get(targetNodeId)!;
    const impact = computeRepairImpactV1({ schemaVersion: 1, predecessorPlan: input.predecessorPlan, targetNodeIds: [targetNodeId] });
    if (impact.status !== "computed") return unavailable("PLAN_INTEGRITY_INVALID");
    const nodeAffected = new Set(impact.affectedNodeIds);
    const nodeDeliverables = new Set(input.predecessorPlan.body.finalPorts
      .filter((port) => nodeAffected.has(port.nodeId) && nodeById.get(port.nodeId)?.required)
      .map((port) => port.deliverableId));
    const defectKinds = new Set(nodeDefects.map((defect) => defect.kind));
    const repairClasses = new Set(nodeDefects.map((defect) => defect.repairClass as "local_transform" | "targeted_recompute"));
    const choices = input.catalog.body.recipes.flatMap((recipe): RecipeChoice[] => {
      if (!trustedOperations.has(recipe.operationId) || !recipe.allowedLanes.includes(lane)
        || !recipe.allowedModes.includes(input.mode) || recipe.costUnitId !== input.costUnitId
        || recipe.qualityQualificationDigest !== input.qualityQualificationDigest) return [];
      if (recipe.operationKind === "model_recompute" && input.profile !== "qualified") return [];
      if (recipe.maxAffectedNodes < impact.affectedNodeIds.length || recipe.maxAffectedDeliverables < nodeDeliverables.size) return [];
      if ([...defectKinds].some((kind) => !recipe.defectKinds.includes(kind))
        || [...repairClasses].some((repairClass) => !recipe.repairClasses.includes(repairClass))) return [];
      if (recipe.requiredProofKinds.some((kind) => !provenProofKinds.has(kind))) return [];
      if (impact.invalidatedGateIds.some((gateId) => !recipe.requiredFreshGateIds.includes(gateId))) return [];
      return [{
        targetNodeId,
        defectIds: nodeDefects.map((defect) => defect.defectId).sort(),
        recipe,
        affectedNodeIds: impact.affectedNodeIds,
        invalidatedGateIds: impact.invalidatedGateIds,
        affectedDeliverableCount: nodeDeliverables.size,
      }];
    });
    if (choices.length === 0) return unavailable("NO_ELIGIBLE_RECIPE");
    candidateGroups.set(targetNodeId, choices);
  }

  const planOrder = topologicalIndex(input.predecessorPlan.body.nodes);
  const orderedTargets = [...targetNodeIds].sort((a, b) => planOrder.get(a)! - planOrder.get(b)! || compareAscii(a, b));
  const strategies: Strategy[] = [];
  let expansions = 0;
  let searchLimitExceeded = false;
  let sawModelCap = false;
  let sawBudgetCap = false;
  const requiredObligations = new Set(input.requiredObligationIds);
  const capacityByDimension = new Map(input.budgetEvidence.dimensions.map((item) => [dimensionKey(item), item]));

  const walk = (index: number, actions: RecipeChoice[], obligations: Set<string>, cost: bigint, costByDimension: Map<string, bigint>, wall: number, sends: number): void => {
    if (searchLimitExceeded) return;
    expansions += 1;
    if (expansions > MAX_STRATEGY_EXPANSIONS) { searchLimitExceeded = true; return; }
    if (index === orderedTargets.length) {
      if (obligations.size !== requiredObligations.size || [...requiredObligations].some((id) => !obligations.has(id))) return;
      for (const capacity of input.budgetEvidence.dimensions) {
        const availableAfterMandatory = BigInt(capacity.availableMicros) - BigInt(capacity.mandatoryUnallocatedMicros);
        if (availableAfterMandatory < 0n) { sawBudgetCap = true; return; }
        const amount = costByDimension.get(dimensionKey(capacity)) ?? 0n;
        if (amount > availableAfterMandatory) { sawBudgetCap = true; return; }
      }
      for (const [key] of costByDimension) {
        const capacity = capacityByDimension.get(key);
        if (!capacity) { sawBudgetCap = true; return; }
      }
      strategies.push({ actions: [...actions], obligationIds: new Set(obligations), costMicros: cost,
        costByDimension: new Map(costByDimension), wallMs: wall, modelSends: sends });
      return;
    }
    const targetNodeId = orderedTargets[index]!;
    for (const choice of candidateGroups.get(targetNodeId)!) {
      const nextSends = sends + choice.recipe.maxModelSends;
      if (nextSends > conditions.remainingModelSends) { sawModelCap = true; continue; }
      const nextWall = wall + choice.recipe.maxWallMs;
      if (nextWall > conditions.remainingWallMs) { sawBudgetCap = true; continue; }
      const nextObligations = new Set(obligations);
      for (const id of choice.recipe.preservedObligationIds) nextObligations.add(id);
      const nextCosts = new Map(costByDimension);
      for (const dimension of choice.recipe.costDimensions) {
        const key = dimensionKey(dimension);
        nextCosts.set(key, (nextCosts.get(key) ?? 0n) + BigInt(dimension.upperBoundMicros));
      }
      actions.push(choice);
      walk(index + 1, actions, nextObligations, cost + BigInt(choice.recipe.allInUpperBoundMicros), nextCosts, nextWall, nextSends);
      actions.pop();
      if (searchLimitExceeded) return;
    }
  };
  walk(0, [], new Set(), 0n, new Map(), 0, 0);

  if (searchLimitExceeded) return unavailable("SEARCH_LIMIT_EXCEEDED");
  if (strategies.length === 0) {
    if (sawModelCap) return unavailable("MODEL_SEND_CAP_EXCEEDED");
    if (sawBudgetCap) return unavailable("BUDGET_OR_DEADLINE_INELIGIBLE");
    return unavailable("NO_ELIGIBLE_RECIPE");
  }

  strategies.sort(compareStrategies);
  const selected = strategies[0]!;
  const body = {
    schemaVersion: 1 as const,
    status: "selected" as const,
    interpretation: "recipe_preflight_only" as const,
    inputDigest: digestJson(input),
    predecessorPlanDigest: input.predecessorPlan.digest,
    evaluationDigest: input.evaluation.digest,
    catalogDigest: input.catalog.digest,
    conditionEvidenceDigest: conditions.evidenceDigest,
    capacityEvidenceDigest: input.budgetEvidence.evidenceDigest,
    actions: selected.actions.map((action) => ({
      targetNodeId: action.targetNodeId,
      defectIds: action.defectIds,
      recipeId: action.recipe.recipeId,
      recipeRevision: action.recipe.recipeRevision,
      operationId: action.recipe.operationId,
      operationKind: action.recipe.operationKind,
      affectedNodeIds: action.affectedNodeIds,
      invalidatedGateIds: action.invalidatedGateIds,
      allInUpperBoundMicros: action.recipe.allInUpperBoundMicros,
      maxWallMs: action.recipe.maxWallMs,
      modelSends: action.recipe.maxModelSends,
    })),
    targetDefectIds: input.targetDefectIds,
    affectedNodeIds: globalImpact.affectedNodeIds,
    invalidatedGateIds: globalImpact.invalidatedGateIds,
    affectedDeliverableCount: affectedDeliverables.size,
    allInUpperBoundMicros: selected.costMicros.toString(),
    fullPathWallUpperBoundMs: selected.wallMs,
    modelSends: selected.modelSends,
  };
  const result = RepairRecipeSelectionResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : unavailable("NO_ELIGIBLE_RECIPE");
}

/** Replay exact selection input; this does not refresh external authorization or capacity evidence. */
export function verifyRepairRecipeSelectionV1(inputValue: unknown, resultValue: unknown): boolean {
  const result = RepairRecipeSelectionResultV1.safeParse(resultValue);
  if (!result.success || result.data.status !== "selected") return false;
  const { digest, ...body } = result.data;
  if (digestJson(body) !== digest) return false;
  const replayed = selectRepairRecipeV1(inputValue);
  return replayed.status === "selected" && replayed.digest === digest;
}

function compareStrategies(a: Strategy, b: Strategy): number {
  const aSends = a.modelSends - b.modelSends;
  if (aSends !== 0) return aSends;
  if (a.costMicros !== b.costMicros) return a.costMicros < b.costMicros ? -1 : 1;
  if (a.wallMs !== b.wallMs) return a.wallMs - b.wallMs;
  const aKey = a.actions.map((action) => `${action.targetNodeId}:${action.recipe.recipeId}:${action.recipe.recipeRevision}`).join("|");
  const bKey = b.actions.map((action) => `${action.targetNodeId}:${action.recipe.recipeId}:${action.recipe.recipeRevision}`).join("|");
  return compareAscii(aKey, bKey);
}

function topologicalIndex(nodes: Array<{ id: string; dependsOn: string[] }>): Map<string, number> {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const indegree = new Map(nodes.map((node) => [node.id, node.dependsOn.length]));
  const outgoing = new Map(nodes.map((node) => [node.id, [] as string[]]));
  for (const node of nodes) for (const dependency of node.dependsOn) {
    if (nodeIds.has(dependency)) outgoing.get(dependency)!.push(node.id);
  }
  const ready = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id).sort(compareAscii);
  const order = new Map<string, number>();
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.set(id, order.size);
    for (const consumer of outgoing.get(id)!.sort(compareAscii)) {
      const next = indegree.get(consumer)! - 1;
      indegree.set(consumer, next);
      if (next === 0) { ready.push(consumer); ready.sort(compareAscii); }
    }
  }
  return order;
}

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function dimensionKey(value: { accountId: string; resourceId: string; windowId: string }): string {
  return `${value.accountId}\u0000${value.resourceId}\u0000${value.windowId}`;
}

function unavailable(reason: Extract<RepairRecipeSelectionResult, { status: "unavailable" }> ["reason"]): RepairRecipeSelectionResult {
  return { schemaVersion: 1, status: "unavailable", reason };
}
