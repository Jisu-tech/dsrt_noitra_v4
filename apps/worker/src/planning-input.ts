import { validateAssessmentV1 } from "@noitra/assessment";
import { validateContextPackV1, validateContextScopeV1 } from "@noitra/context";
import type { AssessmentV1, ContextPackV1, ContextScopeV1, EvaluationProfilePinV1 } from "@noitra/contracts/v1";
import {
  deriveEffectivePlanningLimitsV1,
  resolveEvaluationProfileForAssessmentV1,
  validateRecipeCatalogV1,
  type PlanningLimits,
  type RecipeCatalog,
} from "@noitra/planning";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Counter = z
  .string()
  .refine((value) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n);

/** Lease and immutable pins returned by claim_planning_job. */
export const PlanningJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  quoteId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: Counter,
  planningJobId: z.uuid(),
  fence: Counter,
  attempt: z.number().int().min(1).max(2),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["soul", "noitra"]),
  scopeId: z.uuid(),
  scopeDigest: Digest,
  assessmentDigest: Digest,
  intakeDigest: Digest,
  packId: z.uuid(),
  packDigest: Digest,
  policyRevisionId: z.uuid(),
  membershipEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  contextDisposition: z.enum(["ready", "partial", "needs_segmented_plan"]),
});

const PlanningInputsReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  quoteId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: Counter,
  planningJobId: z.uuid(),
  fence: Counter,
  assessment: z.strictObject({ attemptId: z.uuid(), digest: Digest, body: z.unknown() }),
  scope: z.strictObject({
    scopeId: z.uuid(),
    digest: Digest,
    body: z.unknown(),
    membershipEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    policyRevisionId: z.uuid(),
    catalogRevisionId: z.uuid(),
    catalogRevision: z.string().min(1).max(128),
    catalogEpoch: Counter,
    catalogDigest: Digest,
    catalogSchemaVersion: z.number().int().min(1).max(2_147_483_647),
    catalogManifest: z.unknown(),
    eligibleRecipeRefs: z.array(z.string().min(1).max(257)).max(128),
    eligibleTemplateRefs: z.array(z.string().min(1).max(257)).max(768),
    allowedSchemaRefs: z.array(z.string().min(1).max(128)).max(512),
    liveRevocations: z
      .array(z.strictObject({ recipeId: z.string().min(1).max(128), revision: z.string().min(1).max(128) }))
      .max(128),
  }),
  planningLimitSources: z.strictObject({
    policyRevisionId: z.uuid(),
    quoteId: z.uuid(),
    policy: z.unknown(),
    admission: z.unknown(),
  }),
  contextPack: z.strictObject({
    packId: z.uuid(),
    digest: Digest,
    disposition: z.enum(["ready", "partial", "needs_segmented_plan"]),
    body: z.unknown(),
  }),
});

export type PlanningJobClaim = z.infer<typeof PlanningJobClaimV1>;
export type VerifiedPlanningInputs = {
  claim: PlanningJobClaim;
  assessment: AssessmentV1;
  scope: ContextScopeV1;
  contextPack: ContextPackV1;
  recipeCatalog: RecipeCatalog;
  catalogRevisionId: string;
  quoteId: string;
  effectivePlanningLimits: PlanningLimits;
  catalogRevision: string;
  catalogEpoch: string;
  eligibleRecipeRefs: string[];
  eligibleTemplateRefs: string[];
  allowedSchemaRefs: string[];
  liveRevocations: Array<{ recipeId: string; revision: string }>;
  evaluationProfile: z.infer<typeof EvaluationProfilePinV1> | null;
};

export type PlanningInputValidation =
  | { ok: true; inputs: VerifiedPlanningInputs }
  | {
      ok: false;
      reason:
        | "CLAIM_INVALID"
        | "INPUT_READ_INVALID"
        | "LEASE_BINDING_MISMATCH"
        | "ASSESSMENT_INVALID"
        | "SCOPE_INVALID"
        | "PACK_INVALID"
        | "CATALOG_INVALID"
        | "PLANNING_LIMITS_UNAVAILABLE"
        | "PIN_MISMATCH"
        | "EVALUATION_PROFILE_INVALID"
        | "EVALUATION_PROFILE_UNAVAILABLE";
    };

function isCanonicalSet(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}

/** Validate the database read against the live lease and recompute every immutable artifact digest. */
export function validatePlanningInputsReadV1(
  claimValue: unknown,
  inputValue: unknown,
  deploymentLimitsValue: unknown,
  evaluationProfileValue: unknown = null,
): PlanningInputValidation {
  const claimResult = PlanningJobClaimV1.safeParse(claimValue);
  if (!claimResult.success) return { ok: false, reason: "CLAIM_INVALID" };
  const readResult = PlanningInputsReadV1.safeParse(inputValue);
  if (!readResult.success) return { ok: false, reason: "INPUT_READ_INVALID" };
  const claim = claimResult.data;
  const input = readResult.data;
  if (
    input.workspaceId !== claim.workspaceId ||
    input.runId !== claim.runId ||
    input.laneId !== claim.laneId ||
    input.quoteId !== claim.quoteId ||
    input.stageGeneration !== claim.stageGeneration ||
    input.planningJobId !== claim.planningJobId ||
    input.fence !== claim.fence
  ) {
    return { ok: false, reason: "LEASE_BINDING_MISMATCH" };
  }

  const assessmentResult = validateAssessmentV1({
    schemaVersion: 1,
    digest: input.assessment.digest,
    body: input.assessment.body,
  });
  if (!assessmentResult.ok) return { ok: false, reason: "ASSESSMENT_INVALID" };
  const scopeResult = validateContextScopeV1({ schemaVersion: 1, digest: input.scope.digest, body: input.scope.body });
  if (!scopeResult.ok) return { ok: false, reason: "SCOPE_INVALID" };
  const packResult = validateContextPackV1({
    schemaVersion: 1,
    digest: input.contextPack.digest,
    body: input.contextPack.body,
  });
  if (!packResult.ok) return { ok: false, reason: "PACK_INVALID" };
  const catalog = validateRecipeCatalogV1({
    ...(typeof input.scope.catalogManifest === "object" && input.scope.catalogManifest !== null
      ? input.scope.catalogManifest
      : {}),
    digest: input.scope.catalogDigest,
  });
  if (
    !catalog ||
    catalog.revision !== input.scope.catalogRevision ||
    catalog.schemaVersion !== input.scope.catalogSchemaVersion
  )
    return { ok: false, reason: "CATALOG_INVALID" };
  const catalogRecipeRefs = new Set(catalog.recipes.map((recipe) => `${recipe.id}@${recipe.revision}`));
  const eligibleRecipeRefs = new Set(
    catalog.recipes.filter((recipe) => recipe.state === "approved").map((recipe) => `${recipe.id}@${recipe.revision}`),
  );
  const templateRefs = catalog.recipes.flatMap((recipe) =>
    (recipe.templates ?? []).map((template) => `${template.id}@${template.revision}`),
  );
  const catalogTemplateRefs = new Set(templateRefs);
  const eligibleCatalogRecipes = catalog.recipes.filter(
    (recipe) =>
      recipe.state === "approved" && input.scope.eligibleRecipeRefs.includes(`${recipe.id}@${recipe.revision}`),
  );
  const eligibleTemplateRefs = new Set(
    eligibleCatalogRecipes.flatMap((recipe) =>
      (recipe.templates ?? []).map((template) => `${template.id}@${template.revision}`),
    ),
  );
  const eligibleSchemaRefs = new Set(
    eligibleCatalogRecipes.flatMap((recipe) => recipe.steps.flatMap((step) => step.outputSchemaRefs)),
  );
  const revokedRecipeRefs = input.scope.liveRevocations.map((item) => `${item.recipeId}@${item.revision}`);
  if (
    !isCanonicalSet(input.scope.eligibleRecipeRefs) ||
    !isCanonicalSet(input.scope.eligibleTemplateRefs) ||
    !isCanonicalSet(input.scope.allowedSchemaRefs) ||
    !isCanonicalSet(revokedRecipeRefs) ||
    catalogTemplateRefs.size !== templateRefs.length ||
    input.scope.eligibleRecipeRefs.some((ref) => !eligibleRecipeRefs.has(ref)) ||
    input.scope.eligibleTemplateRefs.some((ref) => !eligibleTemplateRefs.has(ref)) ||
    input.scope.allowedSchemaRefs.some((ref) => !eligibleSchemaRefs.has(ref)) ||
    revokedRecipeRefs.some((ref) => !catalogRecipeRefs.has(ref))
  ) {
    return { ok: false, reason: "CATALOG_INVALID" };
  }

  const { assessment } = assessmentResult;
  const { scope } = scopeResult;
  const { pack } = packResult;
  const profileResolution = resolveEvaluationProfileForAssessmentV1({
    selection: evaluationProfileValue,
    assessment: assessmentResult.assessment,
    contextPack: packResult.pack,
  });
  if (!profileResolution.ok) return { ok: false, reason: profileResolution.reason };
  const evaluationProfile = profileResolution.profile;
  const requiredGateIds = assessment.body.risk.requiredGateIds;
  if (
    evaluationProfile !== null &&
    (JSON.stringify(evaluationProfile.gates.map((gate) => gate.gateId)) !==
      JSON.stringify([...requiredGateIds].sort()) ||
      evaluationProfile.gates.some((gate) =>
        gate.objectiveIds.some(
          (id) =>
            !assessment.body.objectives.some((objective) => objective.id === id) ||
            !pack.body.admittedObjectiveIds.includes(id) ||
            !assessment.body.objectives
              .find((objective) => objective.id === id)!
              .deliverables.some((deliverable) => deliverable.required),
        ),
      ))
  ) {
    return { ok: false, reason: "EVALUATION_PROFILE_INVALID" };
  }
  const stageGeneration = Number(claim.stageGeneration);
  if (
    assessment.digest !== claim.assessmentDigest ||
    assessment.digest !== input.assessment.digest ||
    scope.digest !== claim.scopeDigest ||
    pack.digest !== claim.packDigest ||
    pack.digest !== input.contextPack.digest ||
    pack.body.scopeDigest !== scope.digest ||
    assessment.body.intakeDigest !== claim.intakeDigest ||
    scope.body.intakeDigest !== claim.intakeDigest ||
    pack.body.intakeDigest !== claim.intakeDigest ||
    scope.body.workspaceId !== claim.workspaceId ||
    scope.body.runId !== claim.runId ||
    scope.body.laneId !== claim.laneId ||
    !Number.isSafeInteger(stageGeneration) ||
    scope.body.stageGeneration !== stageGeneration ||
    scope.body.membershipEpoch !== claim.membershipEpoch ||
    scope.body.mode !== claim.mode ||
    scope.body.lane !== claim.lane ||
    input.scope.scopeId !== claim.scopeId ||
    input.scope.membershipEpoch !== claim.membershipEpoch ||
    input.scope.policyRevisionId !== claim.policyRevisionId ||
    input.planningLimitSources.policyRevisionId !== input.scope.policyRevisionId ||
    input.planningLimitSources.quoteId !== claim.quoteId ||
    input.contextPack.packId !== claim.packId ||
    input.contextPack.disposition !== claim.contextDisposition ||
    scope.body.policyRevision !== assessment.body.policyRevision ||
    pack.body.policyRevision !== scope.body.policyRevision ||
    assessment.body.lane !== claim.lane ||
    pack.body.lane !== claim.lane
  ) {
    return { ok: false, reason: "PIN_MISMATCH" };
  }

  const effectiveLimits = deriveEffectivePlanningLimitsV1({
    policy: input.planningLimitSources.policy,
    admission: input.planningLimitSources.admission,
    deployment: deploymentLimitsValue,
  });
  if (!effectiveLimits.ok) return { ok: false, reason: "PLANNING_LIMITS_UNAVAILABLE" };

  return {
    ok: true,
    inputs: {
      claim,
      assessment,
      scope,
      contextPack: pack,
      recipeCatalog: catalog,
      catalogRevisionId: input.scope.catalogRevisionId,
      quoteId: input.quoteId,
      effectivePlanningLimits: effectiveLimits.limits,
      catalogRevision: input.scope.catalogRevision,
      catalogEpoch: input.scope.catalogEpoch,
      eligibleRecipeRefs: input.scope.eligibleRecipeRefs,
      eligibleTemplateRefs: input.scope.eligibleTemplateRefs,
      allowedSchemaRefs: input.scope.allowedSchemaRefs,
      liveRevocations: input.scope.liveRevocations,
      evaluationProfile,
    },
  };
}
