import { z } from "zod";
import { PlanCandidateV1 } from "./plan.js";
import { EvaluationGateReceiptV1, EvaluationGateRequirementV1, EvaluationReportV1 } from "./verification.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const UnsignedMicros = z.string().regex(/^(0|[1-9][0-9]{0,39})$/);
const IdSet = z.array(Id).max(256).refine((items) => new Set(items).size === items.length
  && items.every((item, index) => index === 0 || items[index - 1]! < item),
"IDs must be unique and in stable ASCII order.");
const DigestSet = z.array(Digest).max(256).refine((items) => new Set(items).size === items.length
  && items.every((item, index) => index === 0 || items[index - 1]! < item),
"Digests must be unique and in stable ASCII order.");

export const RepairActionV1 = z.strictObject({
  operationId: Id,
  targetNodeId: Id,
  targetArtifactDigest: Digest,
  defectIds: z.array(Id).min(1).max(64).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  allowedObjectiveIds: z.array(Id).min(1).max(128).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  allowedEvidenceRefs: IdSet,
  editConstraintRef: Id,
  requiredFreshGateIds: z.array(Id).min(1).max(64).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
});

/** Source-resolved allowlist for exact deterministic text edits; its digest alone grants no authority. */
export const RepairTextEditConstraintV1 = z.strictObject({
  schemaVersion: z.literal(1),
  constraintRef: Id,
  repairPlanDigest: Digest,
  operationId: Id,
  operationKind: z.literal("deterministic_local"),
  targetNodeId: Id,
  targetArtifactDigest: Digest,
  maxOutputBytes: z.number().int().min(1).max(256 * 1024),
  permittedEdits: z.array(z.strictObject({
    startByte: z.number().int().min(0).max(256 * 1024),
    endByte: z.number().int().min(1).max(256 * 1024),
    expectedSpanSha256: Digest,
    allowedReplacementSha256: z.array(Digest).min(1).max(32).refine((items) => new Set(items).size === items.length
      && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  })).min(1).max(64).superRefine((edits, ctx) => {
    for (let index = 0; index < edits.length; index += 1) {
      const edit = edits[index]!;
      if (edit.startByte >= edit.endByte) {
        ctx.addIssue({ code: "custom", path: [index, "endByte"], message: "Edit spans must be non-empty half-open byte ranges." });
      }
      const previous = edits[index - 1];
      if (previous && previous.endByte > edit.startByte) {
        ctx.addIssue({ code: "custom", path: [index, "startByte"], message: "Approved edit spans must be sorted and non-overlapping." });
      }
    }
  }),
});

/** Canonical reuse lineage fields covered by the lineage digest. */
export const RepairReusableArtifactLineageBodyV1 = z.strictObject({
  artifactDigest: Digest,
  nodeId: Id,
  requiredGateIds: IdSet,
  operationId: Id,
  operationRevision: Id,
  recipeRevision: Id,
  inputArtifactDigests: DigestSet,
  audienceDigest: Digest,
  scopeDigest: Digest,
  planDigest: Digest,
  policyRevision: Id,
});

/** Reuse claim carries exact operation, inputs, audience, scope and plan lineage plus gate receipts. */
export const RepairReusableArtifactV1 = z.strictObject({
  ...RepairReusableArtifactLineageBodyV1.shape,
  receiptDigests: z.array(Digest).min(1).max(256).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  lineageDigest: Digest,
  verifiedAtUtc: z.iso.datetime(),
  expiresAtUtc: z.iso.datetime(),
}).refine((ref) => Date.parse(ref.verifiedAtUtc) < Date.parse(ref.expiresAtUtc), {
  path: ["expiresAtUtc"], message: "Reusable evidence must remain within its proved validity interval.",
});

export const RepairPlanBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  lane: z.enum(["soul", "noitra"]),
  round: z.number().int().min(1).max(2_147_483_647),
  intakeDigest: Digest,
  assessmentDigest: Digest,
  scopeDigest: Digest,
  subjectDigest: Digest,
  evaluationDigest: Digest,
  predecessorPlanDigest: Digest,
  predecessorBindingDigest: Digest,
  repairPolicyRevision: Id,
  recipeRevision: Id,
  failureFingerprint: Digest,
  actions: z.array(RepairActionV1).min(1).max(16),
  invalidateNodeIds: IdSet,
  invalidateGateIds: IdSet,
  reuseArtifactDigests: DigestSet,
  reuseArtifacts: z.array(RepairReusableArtifactV1).max(256),
  allowanceRefs: IdSet,
  deadlineUtc: z.iso.datetime(),
}).superRefine((plan, ctx) => {
  const actionNodes = plan.actions.map((action) => action.targetNodeId);
  if (new Set(actionNodes).size !== actionNodes.length) {
    ctx.addIssue({ code: "custom", path: ["actions"], message: "Each affected node must have one deduplicated repair action." });
  }
  const invalidNodes = new Set(plan.invalidateNodeIds);
  if (plan.actions.some((action) => !invalidNodes.has(action.targetNodeId))) {
    ctx.addIssue({ code: "custom", path: ["invalidateNodeIds"], message: "Every repaired node must be invalidated and re-evaluated." });
  }
  const invalidGates = new Set(plan.invalidateGateIds);
  if (plan.actions.some((action) => action.requiredFreshGateIds.some((gateId) => !invalidGates.has(gateId)))) {
    ctx.addIssue({ code: "custom", path: ["invalidateGateIds"], message: "Every required fresh gate must be invalidated before recheck." });
  }
  const reusableDigests = plan.reuseArtifacts.map((item) => item.artifactDigest);
  if (reusableDigests.some((digest, index) => index > 0 && reusableDigests[index - 1]! >= digest)
    || reusableDigests.length !== plan.reuseArtifactDigests.length
    || reusableDigests.some((digest, index) => digest !== plan.reuseArtifactDigests[index])) {
    ctx.addIssue({ code: "custom", path: ["reuseArtifactDigests"], message: "Reuse digests must exactly match the ordered lineage references." });
  }
  if (plan.reuseArtifacts.some((item) => invalidNodes.has(item.nodeId))) {
    ctx.addIssue({ code: "custom", path: ["reuseArtifacts"], message: "Invalidated nodes cannot also be reused." });
  }
});

export const RepairPlanV1 = z.strictObject({
  schemaVersion: z.literal(1),
  body: RepairPlanBodyV1,
  digest: Digest,
});

export const RepairImpactInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  predecessorPlan: PlanCandidateV1,
  targetNodeIds: z.array(Id).min(1).max(16).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
});

export const RepairImpactResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("computed"),
    interpretation: z.literal("invalidation_closure_only"),
    predecessorPlanDigest: Digest,
    targetNodeIds: z.array(Id).min(1).max(16).refine((items) => new Set(items).size === items.length
      && items.every((item, index) => index === 0 || items[index - 1]! < item)),
    affectedNodeIds: z.array(Id).min(1).max(16).refine((items) => new Set(items).size === items.length
      && items.every((item, index) => index === 0 || items[index - 1]! < item)),
    invalidatedGateIds: IdSet,
    digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("unavailable"),
    reason: z.enum(["INPUT_INVALID", "PLAN_INTEGRITY_INVALID", "PLAN_GRAPH_INVALID", "TARGET_NODE_INVALID"]),
  }),
]);

/** Exact immutable source projection that a proposed repair plan must match before preflight. */
export const RepairSubjectBindingInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  repairPlan: RepairPlanV1,
  evaluation: EvaluationReportV1,
  predecessorPlan: PlanCandidateV1,
  current: z.strictObject({
    workspaceId: z.uuid(),
    runId: z.uuid(),
    laneId: z.uuid(),
    stageGeneration: z.number().int().min(1).max(2_147_483_647),
    lane: z.enum(["soul", "noitra"]),
    intakeDigest: Digest,
    assessmentDigest: Digest,
    scopeDigest: Digest,
    subjectDigest: Digest,
    predecessorBindingDigest: Digest,
    objectiveIds: IdSet,
    evidenceRefs: IdSet,
    candidateArtifacts: z.array(z.strictObject({ nodeId: Id, artifactDigest: Digest })).min(1).max(16)
      .refine((items) => new Set(items.map((item) => item.nodeId)).size === items.length
        && items.every((item, index) => index === 0 || items[index - 1]!.nodeId < item.nodeId)),
  }),
});

export const RepairSubjectBindingResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("bound"),
    interpretation: z.literal("repair_subject_projection_only"),
    inputDigest: Digest, repairPlanDigest: Digest, evaluationDigest: Digest,
    targetDefectIds: IdSet, impactDigest: Digest, digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("unavailable"),
    reason: z.enum(["INPUT_INVALID", "PLAN_INTEGRITY_INVALID", "EVALUATION_INTEGRITY_INVALID",
      "SUBJECT_MISMATCH", "DEFECT_BINDING_INVALID", "SCOPE_WIDENED", "IMPACT_CLOSURE_INVALID"]),
  }),
]);

const RepairRecipeDefectKindV1 = z.enum(["omission", "format", "calculation", "unsupported_claim", "conflict", "authority", "integrity", "insufficient_proof"]);
const RepairRecipeClassV1 = z.enum(["local_transform", "targeted_recompute"]);
const RepairBudgetCostDimensionV1 = z.strictObject({ accountId: Id, resourceId: Id, windowId: Id, upperBoundMicros: UnsignedMicros });
const RepairBudgetCapacityDimensionV1 = z.strictObject({
  accountId: Id, resourceId: Id, windowId: Id, availableMicros: UnsignedMicros, mandatoryUnallocatedMicros: UnsignedMicros,
});
const RepairBudgetDimensionOrderV1 = <T extends { accountId: string; resourceId: string; windowId: string }>(items: T[]): boolean => {
  const keys = items.map((item) => `${item.accountId}\u0000${item.resourceId}\u0000${item.windowId}`);
  return new Set(keys).size === keys.length && keys.every((key, index) => index === 0 || keys[index - 1]! < key);
};
export const RepairRecipeManifestV1 = z.strictObject({
  recipeId: Id,
  recipeRevision: Id,
  family: Id,
  operationId: Id,
  operationKind: z.enum(["deterministic_local", "model_recompute"]),
  allowedLanes: z.array(z.enum(["soul", "noitra"])).min(1).max(2).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  allowedModes: z.array(z.enum(["work", "war_soul", "war_noitra"])).min(1).max(3).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  defectKinds: z.array(RepairRecipeDefectKindV1).min(1).max(8).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  repairClasses: z.array(RepairRecipeClassV1).min(1).max(2).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  requiredProofKinds: IdSet,
  preservedObligationIds: IdSet,
  qualityQualificationDigest: Digest,
  requiredFreshGateIds: IdSet,
  costUnitId: Id,
  costDimensions: z.array(RepairBudgetCostDimensionV1).min(1).max(128).refine(RepairBudgetDimensionOrderV1),
  maxAffectedNodes: z.number().int().min(1).max(16),
  maxAffectedDeliverables: z.number().int().min(1).max(32),
  /** Full per-invocation upper bound in costUnitId, including required handling and checks. */
  allInUpperBoundMicros: UnsignedMicros,
  maxWallMs: z.number().int().min(1).max(2_147_483_647),
  maxModelSends: z.number().int().min(0).max(1),
}).superRefine((recipe, ctx) => {
  const dimensionalTotal = recipe.costDimensions.reduce((total, dimension) => total + BigInt(dimension.upperBoundMicros), 0n);
  if (dimensionalTotal !== BigInt(recipe.allInUpperBoundMicros)) {
    ctx.addIssue({ code: "custom", path: ["costDimensions"], message: "Per-account/resource/window bounds must sum to the recipe all-in bound in the declared cost unit." });
  }
  if (recipe.operationKind === "deterministic_local" && recipe.maxModelSends !== 0) {
    ctx.addIssue({ code: "custom", path: ["maxModelSends"], message: "Deterministic local recipes cannot require model sends." });
  }
  if (recipe.operationKind === "model_recompute" && recipe.maxModelSends !== 1) {
    ctx.addIssue({ code: "custom", path: ["maxModelSends"], message: "Model repair v1 is limited to one candidate generation." });
  }
  if (recipe.operationKind === "model_recompute" && recipe.repairClasses.some((item) => item !== "targeted_recompute")) {
    ctx.addIssue({ code: "custom", path: ["repairClasses"], message: "Model-backed repair cannot claim a deterministic local-transform class." });
  }
});

export const RepairRecipeCatalogBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  catalogRevision: Id,
  recipes: z.array(RepairRecipeManifestV1).min(1).max(128).refine((items) => new Set(items.map((item) => item.recipeId)).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]!.recipeId < item.recipeId)),
});
export const RepairRecipeCatalogV1 = z.strictObject({ schemaVersion: z.literal(1), body: RepairRecipeCatalogBodyV1, digest: Digest });

export const RepairRecipeSelectionInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  catalog: RepairRecipeCatalogV1,
  predecessorPlan: PlanCandidateV1,
  evaluation: EvaluationReportV1,
  lane: z.enum(["raw", "soul", "noitra"]),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  profile: z.enum(["fixture", "local", "qualified"]),
  subjectManifestDigest: Digest,
  costUnitId: Id,
  qualityQualificationDigest: Digest,
  subjectArtifacts: z.array(z.strictObject({ nodeId: Id, artifactDigest: Digest })).min(1).max(16)
    .refine((items) => new Set(items.map((item) => item.nodeId)).size === items.length
      && items.every((item, index) => index === 0 || items[index - 1]!.nodeId < item.nodeId)),
  targetDefectIds: z.array(Id).min(1).max(16).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  requiredObligationIds: z.array(Id).min(1).max(256).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  trustedOperationIds: IdSet,
  provenProofKinds: IdSet,
  budgetEvidence: z.strictObject({
    evidenceDigest: Digest,
    capacityComplete: z.boolean(),
    unresolvedPotentialDispatch: z.boolean(),
    dimensions: z.array(RepairBudgetCapacityDimensionV1).min(1).max(128).refine(RepairBudgetDimensionOrderV1),
  }),
  currentConditions: z.strictObject({
    evidenceDigest: Digest,
    cancelled: z.boolean(),
    policyAllowsRepair: z.boolean(),
    scopeResolved: z.boolean(),
    authorizationCurrent: z.boolean(),
    effectsResolved: z.boolean(),
    candidateBytesAvailable: z.boolean(),
    verifierAvailable: z.boolean(),
    completionBoundsProven: z.boolean(),
    remainingWallMs: z.number().int().min(0).max(2_147_483_647),
    remainingModelSends: z.number().int().min(0).max(16),
    roundAvailable: z.boolean(),
    originalModePinsPreserved: z.boolean(),
  }),
});

export const RepairRecipeSelectionResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("selected"), interpretation: z.literal("recipe_preflight_only"),
    inputDigest: Digest, predecessorPlanDigest: Digest, evaluationDigest: Digest, catalogDigest: Digest, conditionEvidenceDigest: Digest, capacityEvidenceDigest: Digest,
    actions: z.array(z.strictObject({
      targetNodeId: Id, defectIds: z.array(Id).min(1).max(16).refine((items) => new Set(items).size === items.length
        && items.every((item, index) => index === 0 || items[index - 1]! < item)), recipeId: Id, recipeRevision: Id, operationId: Id,
      operationKind: z.enum(["deterministic_local", "model_recompute"]), affectedNodeIds: IdSet, invalidatedGateIds: IdSet,
      allInUpperBoundMicros: UnsignedMicros, maxWallMs: z.number().int().min(1), modelSends: z.number().int().min(0).max(1),
    })).min(1).max(16),
    targetDefectIds: IdSet, affectedNodeIds: IdSet, invalidatedGateIds: IdSet,
    affectedDeliverableCount: z.number().int().min(1).max(32), allInUpperBoundMicros: UnsignedMicros,
    fullPathWallUpperBoundMs: z.number().int().min(1).max(2_147_483_647), modelSends: z.number().int().min(0).max(16),
    digest: Digest,
  }).superRefine((result, ctx) => {
    const actionNodeIds = result.actions.map((action) => action.targetNodeId);
    const actionDefects = result.actions.flatMap((action) => action.defectIds).sort();
    const actionAffectedNodes = [...new Set(result.actions.flatMap((action) => action.affectedNodeIds))].sort();
    const actionInvalidatedGates = [...new Set(result.actions.flatMap((action) => action.invalidatedGateIds))].sort();
    const totalCost = result.actions.reduce((sum, action) => sum + BigInt(action.allInUpperBoundMicros), 0n);
    const totalWall = result.actions.reduce((sum, action) => sum + action.maxWallMs, 0);
    const totalSends = result.actions.reduce((sum, action) => sum + action.modelSends, 0);
    if (new Set(actionNodeIds).size !== actionNodeIds.length
      || actionDefects.length !== result.targetDefectIds.length
      || actionDefects.some((id, index) => id !== result.targetDefectIds[index])
      || actionAffectedNodes.length !== result.affectedNodeIds.length
      || actionAffectedNodes.some((id, index) => id !== result.affectedNodeIds[index])
      || actionInvalidatedGates.length !== result.invalidatedGateIds.length
      || actionInvalidatedGates.some((id, index) => id !== result.invalidatedGateIds[index])
      || totalCost !== BigInt(result.allInUpperBoundMicros)
      || totalWall !== result.fullPathWallUpperBoundMs || totalSends !== result.modelSends) {
      ctx.addIssue({ code: "custom", path: ["actions"], message: "Composed repair totals, targets and invalidation sets must exactly match their action records." });
    }
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("unavailable"),
    reason: z.enum(["INPUT_INVALID", "RAW_INELIGIBLE", "MODE_LANE_MISMATCH", "CATALOG_INTEGRITY_INVALID", "PLAN_INTEGRITY_INVALID", "EVALUATION_INTEGRITY_INVALID", "EVALUATION_NOT_REPAIR_CANDIDATE", "TARGET_DEFECT_INVALID", "TARGET_ARTIFACT_INVALID", "CANCELLED", "POLICY_BLOCKED", "SCOPE_UNAVAILABLE", "EFFECT_UNRESOLVED", "ROUND_EXHAUSTED", "MODEL_SEND_CAP_EXCEEDED", "BUDGET_OR_DEADLINE_INELIGIBLE", "SEARCH_LIMIT_EXCEEDED", "VERIFY_UNAVAILABLE", "NO_ELIGIBLE_RECIPE"]),
  }),
]);

export const RepairReuseVerificationInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  claim: RepairReusableArtifactV1,
  nowUtc: z.iso.datetime(),
  current: z.strictObject({
    runId: z.uuid(), laneId: z.uuid(), stageGeneration: z.number().int().min(1).max(2_147_483_647),
    intakeDigest: Digest, subjectManifestDigest: Digest, scopeDigest: Digest, rubricDigest: Digest,
    planDigest: Digest, policyRevision: Id, recipeRevision: Id, operationId: Id, operationRevision: Id,
    inputArtifactDigests: DigestSet, audienceDigest: Digest, requiredGateIds: IdSet,
    invalidatedNodeIds: IdSet,
  }),
  gateRequirements: z.array(EvaluationGateRequirementV1).min(1).max(256)
    .refine((items) => items.every((item, index) => index === 0 || items[index - 1]!.gateId < item.gateId)),
  receipts: z.array(EvaluationGateReceiptV1).min(1).max(256)
    .refine((items) => items.every((item, index) => index === 0 || items[index - 1]!.body.gateId < item.body.gateId)),
  currentChecks: z.strictObject({
    evidenceDigest: Digest,
    authorizationCurrent: z.boolean(),
    accessCurrent: z.boolean(),
    operationCurrent: z.boolean(),
    policyCurrent: z.boolean(),
  }),
});

export const RepairReuseVerificationResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("verified_within_evidence"), interpretation: z.literal("reuse_proof_projection_only"),
    inputDigest: Digest, artifactDigest: Digest, nodeId: Id, verifiedReceiptDigests: DigestSet,
    conditionEvidenceDigest: Digest, digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("unavailable"),
    reason: z.enum(["INPUT_INVALID", "LINEAGE_INVALID", "EXPIRED", "INVALIDATED_NODE", "PINS_CHANGED", "RECEIPT_SET_INVALID", "RECEIPT_INVALID", "AUTHORIZATION_UNAVAILABLE"]),
  }),
]);

const RepairBudgetDimensionV1 = z.strictObject({
  accountId: Id,
  resourceId: Id,
  windowId: Id,
  availableMicros: UnsignedMicros,
  mandatoryUnallocatedMicros: UnsignedMicros,
  completePathUpperBoundMicros: UnsignedMicros,
});
const RepairBudgetDimensionSetV1 = z.array(RepairBudgetDimensionV1).min(1).max(128).refine((items) => {
  const keys = items.map((item) => `${item.accountId}\u0000${item.resourceId}\u0000${item.windowId}`);
  return new Set(keys).size === keys.length && keys.every((key, index) => index === 0 || keys[index - 1]! < key);
}, "Budget dimensions must be unique and in stable account/resource/window order.");

/** Exact preflight evidence. Available amounts must already exclude committed/in-flight/retained exposure. */
export const RepairBudgetInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  lane: z.enum(["soul", "noitra"]),
  profile: z.enum(["fixture", "local", "qualified"]),
  capacityEvidenceDigest: Digest,
  countersEvidenceDigest: Digest,
  nowUtc: z.iso.datetime(),
  deadlineUtc: z.iso.datetime(),
  remainingWallUpperBoundMs: z.number().int().min(0).max(2_147_483_647),
  roundsUsed: z.number().int().min(0).max(2_147_483_647),
  roundsCap: z.number().int().min(1).max(2_147_483_647),
  modelSendsUsed: z.number().int().min(0).max(2_147_483_647),
  modelSendsCap: z.number().int().min(0).max(2_147_483_647),
  additionalModelSends: z.number().int().min(0).max(1),
  unresolvedPotentialDispatch: z.boolean(),
  capacityComplete: z.boolean(),
  completionBoundsProven: z.boolean(),
  dimensions: RepairBudgetDimensionSetV1,
});

export const RepairBudgetResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("eligible_within_evidence"), interpretation: z.literal("preflight_only"),
    inputDigest: Digest, capacityEvidenceDigest: Digest, countersEvidenceDigest: Digest, digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("ineligible"),
    reason: z.enum(["INPUT_INVALID", "UNRESOLVED_DISPATCH", "CAPACITY_EVIDENCE_INCOMPLETE", "COMPLETION_BOUND_UNPROVEN", "ROUND_CAP_EXHAUSTED", "MODEL_SEND_CAP_EXCEEDED", "PROFILE_EGRESS_FORBIDDEN", "DEADLINE_EXCEEDED", "BUDGET_EXCEEDED"]),
  }),
]);

export const RepairStopReasonV1 = z.enum([
  "REPAIR_POLICY_BLOCKED", "REPAIR_CANCELLED", "REPAIR_INVALID_INPUT", "REPAIR_SCOPE_UNAVAILABLE",
  "REPAIR_EFFECT_UNRESOLVED", "REPAIR_EXHAUSTED", "REPAIR_NO_PROGRESS", "REPAIR_BUDGET_EXCEEDED",
  "REPAIR_DEADLINE_EXCEEDED", "REPAIR_VERIFY_UNAVAILABLE", "REPAIR_NO_ELIGIBLE_RECIPE",
]);

export const RepairDecisionV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("planned"), repairPlanDigest: Digest, successorBindingRef: z.uuid() }),
  z.strictObject({ kind: z.literal("stop"), reason: RepairStopReasonV1, fallbackEvaluationDigest: Digest.optional() }),
  z.strictObject({ kind: z.literal("reconcile"), reason: z.literal("REPAIR_EFFECT_UNRESOLVED"), awaitingAttemptIds: z.array(z.uuid()).min(1).max(64)
    .refine((items) => new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)) }),
]);

export const RepairProgressAssessmentInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  previousEvaluation: EvaluationReportV1,
  successorEvaluation: EvaluationReportV1,
  previousCandidateDigest: Digest,
  successorCandidateDigest: Digest,
  previousFailureFingerprint: Digest,
  successorFailureFingerprint: Digest,
  obligationEvidenceDigest: Digest,
  requiredObligationIds: IdSet,
  targetObligationIds: z.array(Id).min(1).max(256).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  previousUnresolvedObligationIds: IdSet,
  successorUnresolvedObligationIds: IdSet,
  newIndependentProofDigests: DigestSet,
});

export const RepairProgressAssessmentResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1), status: z.enum(["full_eligible", "progressed", "no_progress"]),
    interpretation: z.literal("progress_projection_only"), inputDigest: Digest, previousEvaluationDigest: Digest,
    successorEvaluationDigest: Digest, obligationEvidenceDigest: Digest, previousUnresolvedCount: z.number().int().min(0).max(256),
    successorUnresolvedCount: z.number().int().min(0).max(256), newMaterialDefectCount: z.number().int().min(0).max(256),
    reason: z.enum(["SUCCESSOR_FULLY_ELIGIBLE", "UNRESOLVED_OBLIGATIONS_REDUCED", "UNCHANGED_CANDIDATE_STILL_FAILS", "REPEATED_FAILURE_WITHOUT_NEW_PROOF", "NEW_MATERIAL_FAILURE", "NO_OBLIGATION_REDUCTION"]),
    digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("unavailable"),
    reason: z.enum(["INPUT_INVALID", "REPORT_INTEGRITY_INVALID", "SUBJECT_MISMATCH", "OBLIGATION_EVIDENCE_INVALID"]),
  }),
]);

export const RepairStopAssessmentInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  evidenceDigest: Digest,
  policyAllowsRepair: z.boolean(),
  cancelled: z.boolean(),
  subjectValid: z.boolean(),
  scopeAvailable: z.boolean(),
  unresolvedEffect: z.boolean(),
  awaitingAttemptIds: z.array(z.uuid()).max(64).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  roundsUsed: z.number().int().min(0).max(2_147_483_647),
  roundsCap: z.number().int().min(0).max(2_147_483_647),
  affectedNodes: z.number().int().min(0).max(2_147_483_647),
  affectedNodeCap: z.number().int().min(0).max(2_147_483_647),
  modelSendsUsed: z.number().int().min(0).max(2_147_483_647),
  modelSendsRequired: z.number().int().min(0).max(2_147_483_647),
  modelSendsCap: z.number().int().min(0).max(2_147_483_647),
  evidenceRoundsUsed: z.number().int().min(0).max(2_147_483_647),
  evidenceRoundsRequired: z.number().int().min(0).max(2_147_483_647),
  evidenceRoundsCap: z.number().int().min(0).max(2_147_483_647),
  progressAssessment: z.strictObject({ input: RepairProgressAssessmentInputV1, result: RepairProgressAssessmentResultV1 }).nullable(),
  budgetEligible: z.boolean(),
  deadlineEligible: z.boolean(),
  verifierAvailable: z.boolean(),
  eligibleRecipeAvailable: z.boolean(),
  recipeSelectionDigest: Digest.nullable(),
  budgetAssessmentDigest: Digest.nullable(),
  fallback: z.strictObject({
    evaluationDigest: Digest,
    authorizationCurrent: z.boolean(),
    exactScopeMatches: z.boolean(),
    currentReceiptsPass: z.boolean(),
  }).nullable(),
}).superRefine((input, ctx) => {
  if (!input.unresolvedEffect && input.awaitingAttemptIds.length > 0) {
    ctx.addIssue({ code: "custom", path: ["awaitingAttemptIds"], message: "Attempt references require an unresolved effect state." });
  }
  if (input.eligibleRecipeAvailable !== (input.recipeSelectionDigest !== null)) {
    ctx.addIssue({ code: "custom", path: ["recipeSelectionDigest"], message: "An eligible recipe must have its exact selection digest." });
  }
  if (input.budgetEligible !== (input.budgetAssessmentDigest !== null)) {
    ctx.addIssue({ code: "custom", path: ["budgetAssessmentDigest"], message: "Budget eligibility must carry its exact assessment digest." });
  }
});

export const RepairStopAssessmentResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("stopped"), interpretation: z.literal("ordered_stop_projection_only"),
    inputDigest: Digest, evidenceDigest: Digest, decision: RepairDecisionV1, digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("clear_for_plan"), interpretation: z.literal("preflight_only"),
    inputDigest: Digest, evidenceDigest: Digest, recipeSelectionDigest: Digest, budgetAssessmentDigest: Digest, digest: Digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("already_eligible"), interpretation: z.literal("repair_not_required_projection_only"),
    inputDigest: Digest, evidenceDigest: Digest, progressAssessmentDigest: Digest, evaluationDigest: Digest, digest: Digest,
  }),
  z.strictObject({ schemaVersion: z.literal(1), status: z.literal("unavailable"), reason: z.literal("INPUT_INVALID") }),
]);

/** Semantic fingerprint intentionally excludes attempt IDs, timestamps and the resulting artifact digest. */
export const RepairFailureFingerprintInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  repairPolicyRevision: Id,
  recipeFamily: Id,
  affectedObjectiveIds: z.array(Id).min(1).max(128).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  affectedRequirementIds: z.array(Id).min(1).max(256).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  defectClasses: z.array(z.enum(["omission", "format", "calculation", "unsupported_claim", "conflict", "authority", "integrity", "insufficient_proof"]))
    .min(1).max(8).refine((items) => new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  checkedInputLineageDigests: z.array(Digest).min(1).max(256).refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  relevantEvidenceDigests: DigestSet,
  previousCheckConditionDigest: Digest,
});

export type RepairAction = z.infer<typeof RepairActionV1>;
export type RepairTextEditConstraint = z.infer<typeof RepairTextEditConstraintV1>;
export type RepairReusableArtifactLineageBody = z.infer<typeof RepairReusableArtifactLineageBodyV1>;
export type RepairReusableArtifact = z.infer<typeof RepairReusableArtifactV1>;
export type RepairPlanBody = z.infer<typeof RepairPlanBodyV1>;
export type RepairPlan = z.infer<typeof RepairPlanV1>;
export type RepairImpactInput = z.infer<typeof RepairImpactInputV1>;
export type RepairImpactResult = z.infer<typeof RepairImpactResultV1>;
export type RepairSubjectBindingInput = z.infer<typeof RepairSubjectBindingInputV1>;
export type RepairSubjectBindingResult = z.infer<typeof RepairSubjectBindingResultV1>;
export type RepairRecipeManifest = z.infer<typeof RepairRecipeManifestV1>;
export type RepairRecipeCatalog = z.infer<typeof RepairRecipeCatalogV1>;
export type RepairRecipeSelectionInput = z.infer<typeof RepairRecipeSelectionInputV1>;
export type RepairRecipeSelectionResult = z.infer<typeof RepairRecipeSelectionResultV1>;
export type RepairReuseVerificationInput = z.infer<typeof RepairReuseVerificationInputV1>;
export type RepairReuseVerificationResult = z.infer<typeof RepairReuseVerificationResultV1>;
export type RepairBudgetInput = z.infer<typeof RepairBudgetInputV1>;
export type RepairBudgetResult = z.infer<typeof RepairBudgetResultV1>;
export type RepairDecision = z.infer<typeof RepairDecisionV1>;
export type RepairStopReason = z.infer<typeof RepairStopReasonV1>;
export type RepairStopAssessmentInput = z.infer<typeof RepairStopAssessmentInputV1>;
export type RepairStopAssessmentResult = z.infer<typeof RepairStopAssessmentResultV1>;
export type RepairProgressAssessmentInput = z.infer<typeof RepairProgressAssessmentInputV1>;
export type RepairProgressAssessmentResult = z.infer<typeof RepairProgressAssessmentResultV1>;
export type RepairFailureFingerprintInput = z.infer<typeof RepairFailureFingerprintInputV1>;
