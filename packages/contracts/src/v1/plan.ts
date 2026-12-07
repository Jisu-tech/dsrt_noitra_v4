import { z } from "zod";
import { TaskFamilyV1 } from "./assessment.js";

export const PlanIdV1 = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
export const PlanDigestV1 = z.string().regex(/^[0-9a-f]{64}$/);
export const PlanModeV1 = z.enum(["work", "war_soul", "war_noitra"]);
export const PlanLaneV1 = z.enum(["soul", "noitra"]);
export const PlanStrategyV1 = z.enum([
  "direct",
  "deterministic",
  "parallel",
  "sequential",
  "segmented",
  "candidate_selection",
]);
export const PlanNodeKindV1 = z.enum([
  "read_evidence",
  "local_transform",
  "generate",
  "verify",
  "render",
  "assemble",
  "select",
]);

const SmallIdentifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const RecipeStepReference = z
  .string()
  .min(1)
  .max(192)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@#/-]*$/);
const PortName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
const SortedIds = z
  .array(SmallIdentifier)
  .max(128)
  .refine((items) => new Set(items).size === items.length, "Identifiers must be unique.");
const NonEmptySortedIds = SortedIds.min(1);
const PositiveBound = z.number().int().min(1).max(2_147_483_647);
const NonNegativeBound = z.number().int().min(0).max(2_147_483_647);

export const PlanningLimitsV1 = z
  .strictObject({
    maxCandidates: z.number().int().min(1).max(3),
    maxNodes: z.number().int().min(1).max(16),
    maxEdges: z.number().int().min(0).max(32),
    maxLongestPath: z.number().int().min(1).max(8),
    maxFanIn: z.number().int().min(1).max(4),
    maxProviderDispatchAttempts: z.number().int().min(0).max(4),
    maxPlanBodyBytes: z
      .number()
      .int()
      .min(1)
      .max(96 * 1024),
    maxPlanArtifactsBytes: z
      .number()
      .int()
      .min(1)
      .max(256 * 1024),
    maxMaterializedBytes: NonNegativeBound,
    maxOutputTokens: NonNegativeBound,
    maxWallMs: NonNegativeBound,
    maxCoverageSegments: z.number().int().min(1).max(4),
    maxConcurrentReadyNodes: z.number().int().min(1).max(2),
    compileSoftMs: z.number().int().min(1).max(2_000),
    compileHardMs: z.number().int().min(1).max(5_000),
  })
  .refine(
    (value) => value.compileSoftMs <= value.compileHardMs,
    "Soft compile deadline must not exceed the hard deadline.",
  );

export const EffectivePlanningLimitsV1 = z.strictObject({
  policy: PlanningLimitsV1,
  admission: PlanningLimitsV1,
  deployment: PlanningLimitsV1,
});

export type PlanningLimitsV1 = z.infer<typeof PlanningLimitsV1>;

export const PortInputV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("task"), intakeDigest: PlanDigestV1 }),
  z.strictObject({ kind: z.literal("fragment"), fragmentId: SmallIdentifier, objectiveId: SmallIdentifier }),
  z.strictObject({ kind: z.literal("segment"), segmentId: SmallIdentifier, objectiveId: SmallIdentifier }),
  z.strictObject({ kind: z.literal("edge"), producerId: SmallIdentifier, port: PortName, schemaRef: SmallIdentifier }),
]);

/** App-owned, versioned local DAG operations. Adding behavior requires a new reviewed registry entry. */
export const LocalOperationDefinitionV1 = z.discriminatedUnion("id", [
  z.strictObject({
    id: z.literal("json.object_merge.v1"),
    revision: z.literal("1.0.0"),
    conflictPolicy: z.literal("reject_different_values"),
    inputMediaType: z.literal("application/json"),
    outputMediaType: z.literal("application/json"),
  }),
  z.strictObject({
    id: z.literal("text.concat.v1"),
    revision: z.literal("1.0.0"),
    ordering: z.literal("declared_edge_order"),
    separator: z.literal("\n\n"),
    inputMediaType: z.literal("text/plain"),
    outputMediaType: z.literal("text/plain"),
  }),
]);

export const ResourceBoundV1 = z.strictObject({
  maxMaterializedBytes: NonNegativeBound,
  maxOutputTokens: NonNegativeBound,
  maxDispatches: NonNegativeBound,
  maxAttempts: PositiveBound,
  maxWallMs: PositiveBound,
});

export const PlanNodeV1 = z
  .strictObject({
    id: SmallIdentifier,
    kind: PlanNodeKindV1,
    recipeStepRef: RecipeStepReference,
    localOperation: LocalOperationDefinitionV1.optional(),
    /** Trusted authored guidance copied from the pinned recipe step, never from task content. */
    recipeInstructions: z.string().min(1).max(4096).optional(),
    objectiveIds: SortedIds,
    deliverableIds: SortedIds,
    dependsOn: SortedIds,
    inputs: z.array(PortInputV1).max(32),
    outputs: z
      .array(z.strictObject({ port: PortName, schemaRef: SmallIdentifier }))
      .min(1)
      .max(16),
    capabilityRequirementIds: SortedIds,
    requiredGateIds: SortedIds,
    limits: ResourceBoundV1,
    required: z.boolean(),
  })
  .superRefine((node, context) => {
    if (node.recipeInstructions !== undefined && new TextEncoder().encode(node.recipeInstructions).byteLength > 8192) {
      context.addIssue({
        code: "custom",
        path: ["recipeInstructions"],
        message: "Recipe instructions exceed the UTF-8 byte limit.",
      });
    }
  });

/** Immutable evaluation selection copied from the approved assessment policy into a plan. */
export const EvaluationProfilePinV1 = z
  .strictObject({
    evaluationPolicyRevision: SmallIdentifier,
    rubricDigest: PlanDigestV1,
    policyDigest: PlanDigestV1,
    gates: z
      .array(
        z.strictObject({
          gateId: SmallIdentifier,
          verifierId: SmallIdentifier,
          verifierRevision: SmallIdentifier,
          objectiveIds: NonEmptySortedIds,
        }),
      )
      .min(1)
      .max(32),
  })
  .superRefine((profile, context) => {
    if (profile.gates.some((gate, index) => index > 0 && profile.gates[index - 1]!.gateId >= gate.gateId)) {
      context.addIssue({
        code: "custom",
        path: ["gates"],
        message: "Evaluation gate pins must be unique and sorted by gate ID.",
      });
    }
  });

const SortedTaskFamiliesV1 = z
  .array(TaskFamilyV1)
  .min(1)
  .max(12)
  .refine(
    (items) =>
      new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item),
    "Task families must be unique and in stable ASCII order.",
  );

/**
 * Approved policy-side selector for materializing a run-specific evaluation pin.
 * Objective IDs are intentionally derived from the verified assessment at plan
 * time; policy authors bind the supported risk/family/gate tuple instead.
 */
export const EvaluationProfileSelectorCatalogV1 = z
  .strictObject({
    schemaVersion: z.literal(1),
    profiles: z
      .array(
        z.strictObject({
          selectorId: SmallIdentifier,
          riskTiers: z
            .array(z.enum(["R0", "R1", "R2", "R3"]))
            .min(1)
            .max(4)
            .refine(
              (items) =>
                new Set(items).size === items.length &&
                items.every((item, index) => index === 0 || items[index - 1]! < item),
              "Risk tiers must be unique and ordered.",
            ),
          taskFamilies: SortedTaskFamiliesV1,
          requiredGateIds: NonEmptySortedIds,
          evaluationPolicyRevision: SmallIdentifier,
          rubricDigest: PlanDigestV1,
          policyDigest: PlanDigestV1,
          gates: z
            .array(
              z.strictObject({
                gateId: SmallIdentifier,
                verifierId: SmallIdentifier,
                verifierRevision: SmallIdentifier,
                objectiveFamilies: SortedTaskFamiliesV1,
              }),
            )
            .min(1)
            .max(32),
        }),
      )
      .min(1)
      .max(64),
  })
  .superRefine((catalog, context) => {
    const selectors = new Set<string>();
    for (const [index, profile] of catalog.profiles.entries()) {
      if (index > 0 && catalog.profiles[index - 1]!.selectorId >= profile.selectorId) {
        context.addIssue({
          code: "custom",
          path: ["profiles", index, "selectorId"],
          message: "Profiles must be unique and ordered by selector ID.",
        });
      }
      if (selectors.has(profile.selectorId)) {
        context.addIssue({
          code: "custom",
          path: ["profiles", index, "selectorId"],
          message: "Selector IDs must be unique.",
        });
      }
      selectors.add(profile.selectorId);
      for (const prior of catalog.profiles.slice(0, index)) {
        const sameFamilies = JSON.stringify(prior.taskFamilies) === JSON.stringify(profile.taskFamilies);
        const sameGates = JSON.stringify(prior.requiredGateIds) === JSON.stringify(profile.requiredGateIds);
        const tierOverlap = profile.riskTiers.some((tier) => prior.riskTiers.includes(tier));
        if (sameFamilies && sameGates && tierOverlap) {
          context.addIssue({
            code: "custom",
            path: ["profiles", index],
            message: "Selector match tuples must not overlap.",
          });
        }
      }
      const gateIds = profile.gates.map((gate) => gate.gateId);
      if (
        JSON.stringify(gateIds) !== JSON.stringify(profile.requiredGateIds) ||
        profile.gates.some((gate, gateIndex) => gateIndex > 0 && profile.gates[gateIndex - 1]!.gateId >= gate.gateId) ||
        profile.gates.some((gate) => gate.objectiveFamilies.some((family) => !profile.taskFamilies.includes(family)))
      ) {
        context.addIssue({
          code: "custom",
          path: ["profiles", index, "gates"],
          message: "Gate definitions must exactly match the required gates and stay within the selected task families.",
        });
      }
      if (profile.taskFamilies.includes("unknown")) {
        context.addIssue({
          code: "custom",
          path: ["profiles", index, "taskFamilies"],
          message: "Unknown task families cannot select an executable evaluation profile.",
        });
      }
    }
  });

export const PlanBodyV1 = z
  .strictObject({
    schemaVersion: z.literal(1),
    mode: PlanModeV1,
    lane: PlanLaneV1,
    intakeDigest: PlanDigestV1,
    assessmentDigest: PlanDigestV1,
    contextPackDigest: PlanDigestV1,
    scopeDigest: PlanDigestV1,
    policyRevision: SmallIdentifier,
    recipeCatalogRevision: SmallIdentifier,
    recipeRevision: SmallIdentifier,
    templateId: SmallIdentifier,
    templateRevision: SmallIdentifier,
    strategy: PlanStrategyV1,
    nodes: z.array(PlanNodeV1).min(1).max(16),
    finalPorts: z
      .array(z.strictObject({ deliverableId: SmallIdentifier, nodeId: SmallIdentifier, port: PortName }))
      .min(1)
      .max(32),
    mandatoryChecks: z
      .array(z.strictObject({ gateId: SmallIdentifier, nodeId: SmallIdentifier, targetIds: SortedIds }))
      .max(32),
    evaluationProfile: EvaluationProfilePinV1.optional(),
    continuedObjectiveIds: SortedIds,
    omittedObjectiveIds: SortedIds,
    coverageManifestDigest: PlanDigestV1.optional(),
    predecessorDigest: PlanDigestV1.optional(),
  })
  .superRefine((body, context) => {
    const checkIds = body.mandatoryChecks.map((check) => check.gateId);
    const profile = body.evaluationProfile;
    if (checkIds.length > 0 && !profile) {
      context.addIssue({
        code: "custom",
        path: ["evaluationProfile"],
        message: "Plans with mandatory checks require an immutable evaluation profile pin.",
      });
      return;
    }
    if (!profile) return;
    const profileIds = profile.gates.map((gate) => gate.gateId);
    if (JSON.stringify(checkIds) !== JSON.stringify(profileIds)) {
      context.addIssue({
        code: "custom",
        path: ["evaluationProfile", "gates"],
        message: "Evaluation profile gates must exactly match the plan's mandatory checks.",
      });
      return;
    }
    for (const gate of profile.gates) {
      if (gate.objectiveIds.some((id) => !body.continuedObjectiveIds.includes(id))) {
        context.addIssue({
          code: "custom",
          path: ["evaluationProfile", "gates"],
          message: "Evaluation profile gate scope must be within the continued plan objectives.",
        });
        continue;
      }
      const expectedTargets = body.finalPorts
        .filter((port) => {
          const node = body.nodes.find((candidate) => candidate.id === port.nodeId);
          return node?.objectiveIds.some((id) => gate.objectiveIds.includes(id));
        })
        .map((port) => port.nodeId)
        .sort();
      const actualTargets = body.mandatoryChecks.find((check) => check.gateId === gate.gateId)?.targetIds ?? [];
      if (
        expectedTargets.length === 0 ||
        JSON.stringify([...new Set(expectedTargets)]) !== JSON.stringify(actualTargets)
      ) {
        context.addIssue({
          code: "custom",
          path: ["mandatoryChecks"],
          message: "Each evaluation gate must target exactly the final plan nodes for its pinned objective scope.",
        });
      }
    }
  });

export const PlanResourceUpperBoundV1 = z.strictObject({
  maxMaterializedBytes: NonNegativeBound,
  maxOutputTokens: NonNegativeBound,
  maxDispatchAttempts: NonNegativeBound,
  maxWallMs: NonNegativeBound,
});

export const PlanCandidateV1 = z.strictObject({
  schemaVersion: z.literal(1),
  digest: PlanDigestV1,
  body: PlanBodyV1,
  resourceUpperBound: PlanResourceUpperBoundV1,
});

export const PlanReasonCodeV1 = z.enum([
  "PLAN_INPUT_INTEGRITY_FAILED",
  "PLAN_SCOPE_BLOCKED",
  "PLAN_REQUIRED_EVIDENCE_MISSING",
  "PLAN_COVERAGE_OVERFLOW",
  "PLAN_MODE_INELIGIBLE",
  "PLAN_CAPACITY_UNVERIFIED",
  "PLAN_VERIFIER_UNAVAILABLE",
  "PLAN_RECIPE_UNAVAILABLE",
  "PLAN_GRAPH_INVALID",
  "PLAN_RESOURCE_CAP_EXCEEDED",
  "PLAN_CLARIFICATION_REQUIRED",
]);

export const PlanDecisionV1 = z
  .discriminatedUnion("status", [
    z.strictObject({
      schemaVersion: z.literal(1),
      status: z.literal("prepared"),
      candidateDigests: z.array(PlanDigestV1).min(1).max(3),
    }),
    z.strictObject({
      schemaVersion: z.literal(1),
      status: z.literal("partial"),
      candidateDigests: z.array(PlanDigestV1).min(1).max(3),
      continuedObjectiveIds: SortedIds,
      omittedObjectiveIds: SortedIds,
      omissionReasons: z
        .array(z.strictObject({ objectiveId: SmallIdentifier, code: PlanReasonCodeV1 }))
        .min(1)
        .max(128),
    }),
    z.strictObject({
      schemaVersion: z.literal(1),
      status: z.literal("blocked"),
      candidateDigests: z.tuple([]),
      reasonCodes: z.array(PlanReasonCodeV1).min(1).max(16),
    }),
    z.strictObject({
      schemaVersion: z.literal(1),
      status: z.literal("clarify"),
      candidateDigests: z.array(PlanDigestV1).max(3),
      reasonCodes: z.array(PlanReasonCodeV1).min(1).max(16),
      questions: z.array(z.string().min(1).max(1000)).min(1).max(8),
      guardedBranches: z
        .array(
          z.strictObject({
            branchId: SmallIdentifier,
            condition: z
              .string()
              .min(1)
              .refine((value) => new TextEncoder().encode(value).byteLength <= 512),
            allowedObjectiveIds: NonEmptySortedIds,
            eligibleCapabilityRequirementIds: SortedIds,
            candidateDigest: PlanDigestV1,
          }),
        )
        .min(1)
        .max(2)
        .optional(),
    }),
  ])
  .superRefine((decision, ctx) => {
    if (decision.status !== "clarify") return;
    const branches = decision.guardedBranches;
    if (!branches) {
      if (decision.candidateDigests.length > 0)
        ctx.addIssue({
          code: "custom",
          path: ["candidateDigests"],
          message: "Clarification without guarded branches cannot carry candidates.",
        });
      return;
    }
    const branchIds = branches.map((branch) => branch.branchId);
    const branchDigests = [...new Set(branches.map((branch) => branch.candidateDigest))].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const branchScopeByDigest = new Map<string, string>();
    for (const branch of branches) {
      const scope = JSON.stringify([branch.allowedObjectiveIds, branch.eligibleCapabilityRequirementIds]);
      const priorScope = branchScopeByDigest.get(branch.candidateDigest);
      if (priorScope !== undefined && priorScope !== scope) {
        ctx.addIssue({
          code: "custom",
          path: ["guardedBranches"],
          message: "A shared guarded candidate cannot bind different branch scopes.",
        });
      }
      branchScopeByDigest.set(branch.candidateDigest, scope);
    }
    if (
      !decision.candidateDigests.length ||
      branchIds.some((id, index) => index > 0 && branchIds[index - 1]! >= id) ||
      branches.some((branch) =>
        branch.allowedObjectiveIds.some((id, index) => index > 0 && branch.allowedObjectiveIds[index - 1]! >= id),
      ) ||
      branches.some((branch) =>
        branch.eligibleCapabilityRequirementIds.some(
          (id, index) => index > 0 && branch.eligibleCapabilityRequirementIds[index - 1]! >= id,
        ),
      ) ||
      decision.candidateDigests.some((digest, index) => index > 0 && decision.candidateDigests[index - 1]! >= digest) ||
      JSON.stringify(branchDigests) !== JSON.stringify(decision.candidateDigests)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["guardedBranches"],
        message: "Guarded branches must bind sorted unique candidates to sorted objective scopes.",
      });
    }
  });

export type PortInputV1 = z.infer<typeof PortInputV1>;
export type ResourceBoundV1 = z.infer<typeof ResourceBoundV1>;
export type PlanNodeV1 = z.infer<typeof PlanNodeV1>;
export type EvaluationProfilePinV1 = z.infer<typeof EvaluationProfilePinV1>;
export type EvaluationProfileSelectorCatalogV1 = z.infer<typeof EvaluationProfileSelectorCatalogV1>;
export type LocalOperationDefinitionV1 = z.infer<typeof LocalOperationDefinitionV1>;
export type PlanBodyV1 = z.infer<typeof PlanBodyV1>;
export type PlanCandidateV1 = z.infer<typeof PlanCandidateV1>;
export type PlanDecisionV1 = z.infer<typeof PlanDecisionV1>;
export type PlanReasonCodeV1 = z.infer<typeof PlanReasonCodeV1>;
