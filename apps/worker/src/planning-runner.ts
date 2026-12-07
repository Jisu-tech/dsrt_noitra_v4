import { canonicalJson } from "@noitra/admission";
import { PlanDecisionV1, type PlanCandidateV1 } from "@noitra/contracts/v1";
import {
  constructGuardedPlanBundleFromVerifiedInputsV1,
  constructPlanFromVerifiedInputsV1,
  selectPlanningStrategyV1,
  type PlanningContext,
  type Recipe,
} from "@noitra/planning";
import type { PlanningLimits } from "@noitra/planning";
import type { VerifiedPlanningInputs } from "./planning-input.js";
import { z } from "zod";
import type { Pool } from "pg";
import { validatePlanningInputsReadV1, PlanningJobClaimV1 } from "./planning-input.js";

const LEASE_SECONDS = 120;
const compareId = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const Receipt = z.strictObject({ schemaVersion: z.literal(1), runId: z.uuid(), laneId: z.uuid(),
  stageGeneration: z.number().int().positive(), decisionId: z.uuid(),
  status: z.enum(["prepared", "partial", "blocked", "clarify"]), candidateCount: z.number().int().min(0).max(3), routeQueued: z.boolean() });
type PlanningOutput = { decision: z.infer<typeof PlanDecisionV1>; candidates: PlanCandidateV1[] };

function withoutCandidates(decision: z.infer<typeof PlanDecisionV1>): PlanningOutput {
  return { decision, candidates: [] };
}

function blocked(code: "PLAN_INPUT_INTEGRITY_FAILED" | "PLAN_SCOPE_BLOCKED" | "PLAN_REQUIRED_EVIDENCE_MISSING"
  | "PLAN_COVERAGE_OVERFLOW" | "PLAN_MODE_INELIGIBLE" | "PLAN_CAPACITY_UNVERIFIED"
  | "PLAN_VERIFIER_UNAVAILABLE" | "PLAN_RECIPE_UNAVAILABLE" | "PLAN_GRAPH_INVALID"
  | "PLAN_RESOURCE_CAP_EXCEEDED" | "PLAN_CLARIFICATION_REQUIRED") {
  return PlanDecisionV1.parse({ schemaVersion: 1, status: "blocked", candidateDigests: [], reasonCodes: [code] });
}

function planningContext(inputs: VerifiedPlanningInputs): PlanningContext {
  const { assessment, contextPack: pack, scope, recipeCatalog: catalog, claim } = inputs;
  const admittedIds = new Set(pack.body.admittedObjectiveIds);
  const requiredObjectives = assessment.body.requirements.filter((item) => item.required && admittedIds.has(item.objectiveId)).map((item) => item.objectiveId);
  const requiredDeliverableObjectives = assessment.body.objectives.flatMap((objective) =>
    admittedIds.has(objective.id) ? objective.deliverables.filter((deliverable) => deliverable.required).map(() => objective.id) : []);
  const eligibleRecipes = new Set(inputs.eligibleRecipeRefs);
  const trustedAssemblyRefs = catalog.recipes.filter((recipe) => eligibleRecipes.has(`${recipe.id}@${recipe.revision}`))
    .flatMap((recipe: Recipe) => recipe.steps.filter((step) => step.crossObjectiveAssembly)
      .map((step) => `${recipe.id}@${recipe.revision}#${step.id}`));
  const segments = pack.body.coverageManifest?.segments ?? [];
  return {
    schemaVersion: 1,
    mode: claim.mode,
    lane: claim.lane,
    intakeDigest: claim.intakeDigest,
    assessmentDigest: assessment.digest,
    contextPackDigest: pack.digest,
    scopeDigest: scope.digest,
    policyRevision: assessment.body.policyRevision,
    assessmentPolicyRevision: assessment.body.policyRevision,
    contextPolicyRevision: scope.body.policyRevision,
    recipeCatalogRevision: catalog.revision,
    authorizedObjectiveIds: [...pack.body.admittedObjectiveIds].sort(),
    mandatoryObjectiveIds: [...new Set([...requiredObjectives, ...requiredDeliverableObjectives])].sort(),
    requiredDeliverables: assessment.body.objectives.filter((objective) => pack.body.admittedObjectiveIds.includes(objective.id))
      .flatMap((objective) => objective.deliverables.map((deliverable) => ({ id: deliverable.id, objectiveId: objective.id, mandatory: deliverable.required })))
      .sort((a, b) => compareId(a.id, b.id)),
    mandatoryGates: (inputs.evaluationProfile?.gates ?? []).map((gate) => ({
      id: gate.gateId,
      deliverableIds: inputs.assessment.body.objectives
        .filter((objective) => gate.objectiveIds.includes(objective.id))
        .flatMap((objective) => objective.deliverables.filter((deliverable) => deliverable.required).map((deliverable) => deliverable.id))
        .sort(compareId),
    })),
    evaluationProfile: inputs.evaluationProfile,
    authorizedFragments: pack.body.fragments.map((fragment) => ({ id: fragment.fragmentId, objectiveIds: [...fragment.visibleToObjectiveIds].sort() }))
      .sort((a, b) => compareId(a.id, b.id)),
    authorizedSegments: segments.map((segment) => ({ id: segment.id, objectiveIds: [...segment.objectiveIds].sort() }))
      .sort((a, b) => compareId(a.id, b.id)),
    approvedCrossObjectiveAssemblyStepRefs: [...new Set(trustedAssemblyRefs)].sort(),
    allowedCrossObjectiveDeliverableIds: [],
    eligibleRecipeRefs: [...inputs.eligibleRecipeRefs].sort(),
    eligibleTemplateRefs: [...inputs.eligibleTemplateRefs].sort(),
    liveRevocations: inputs.liveRevocations,
    capabilityRequirementScopes: assessment.body.requirements.filter((item) => item.required && pack.body.admittedObjectiveIds.includes(item.objectiveId))
      .map((item) => ({ requirementId: item.id, objectiveIds: [item.objectiveId] })).sort((a, b) => compareId(a.requirementId, b.requirementId)),
    eligibleCapabilityRequirementIds: assessment.body.requirements.filter((item) => item.required && pack.body.admittedObjectiveIds.includes(item.objectiveId))
      .map((item) => item.id).sort(compareId),
    allowedSchemaRefs: [...inputs.allowedSchemaRefs].sort(),
    ...(pack.body.coverageManifestDigest ? { coverageManifestDigest: pack.body.coverageManifestDigest } : {}),
    allowPartial: pack.body.disposition === "partial",
  };
}

function selectedRecipe(inputs: VerifiedPlanningInputs, strategy: Recipe["strategies"][number], taskFamilies: readonly string[]): { recipe: Recipe; template: NonNullable<Recipe["templates"]>[number] } | null {
  for (const recipe of inputs.recipeCatalog.recipes as Recipe[]) {
    if (recipe.state !== "approved" || !recipe.modes.includes(inputs.claim.mode) || !recipe.lanes.includes(inputs.claim.lane)
      || !recipe.strategies.includes(strategy) || !inputs.eligibleRecipeRefs.includes(`${recipe.id}@${recipe.revision}`)
      || !recipe.taskFamilies || taskFamilies.some((family) => !recipe.taskFamilies!.includes(family as NonNullable<Recipe["taskFamilies"]>[number]))
      || inputs.liveRevocations.some((revocation) => revocation.recipeId === recipe.id && revocation.revision === recipe.revision)) continue;
    const template = recipe.templates?.find((candidate) => candidate.strategy === strategy
      && inputs.eligibleTemplateRefs.includes(`${candidate.id}@${candidate.revision}`));
    if (template) return { recipe, template };
  }
  return null;
}

function request(inputs: VerifiedPlanningInputs, selected: NonNullable<ReturnType<typeof selectedRecipe>>) {
  const admitted = new Set(inputs.contextPack.body.admittedObjectiveIds);
  const continued = [...inputs.contextPack.body.continuedObjectiveIds].sort();
  return {
    recipeId: selected.recipe.id, recipeRevision: selected.recipe.revision,
    templateId: selected.template.id, templateRevision: selected.template.revision,
    strategy: selected.template.strategy,
    continuedObjectiveIds: continued,
    omittedObjectiveIds: [...admitted].filter((id) => !continued.includes(id)).sort(),
  };
}

type IndependentEvidenceInputs = Pick<VerifiedPlanningInputs, "assessment" | "scope" | "contextPack">;

function independentObjectiveEvidenceIsInScope(inputs: IndependentEvidenceInputs, objectiveId: string,
  evidence: NonNullable<VerifiedPlanningInputs["assessment"]["body"]["objectiveRelationships"]>[number]["evidence"]): boolean {
  return evidence.every((ref) => inputs.scope.body.members.some((member) => member.visibleToObjectiveIds.includes(objectiveId)
    && (ref.kind === "span"
      ? (member.source.assessmentSourceId ?? member.source.sourceId) === ref.sourceId
        && member.source.representationDigest === ref.sha256
      : member.source.representationId === ref.representationId && member.source.representationDigest === ref.sha256)));
}

export function explicitlyIndependentDeliverableCountV1(
  inputs: IndependentEvidenceInputs,
  context: Pick<PlanningContext, "authorizedObjectiveIds" | "requiredDeliverables">,
): number {
  const objectiveIds = context.authorizedObjectiveIds;
  if (inputs.assessment.body.decision.kind !== "proceed" || inputs.contextPack.body.disposition !== "ready" || objectiveIds.length < 2) return 0;
  const relation = inputs.assessment.body.objectiveRelationships?.find((item) => item.kind === "independent_set"
    && objectiveIds.every((objectiveId) => item.objectiveIds.includes(objectiveId)));
  if (!relation || !objectiveIds.every((objectiveId) => independentObjectiveEvidenceIsInScope(inputs, objectiveId, relation.evidence))) return 0;
  return context.requiredDeliverables.filter((item) => item.mandatory && objectiveIds.includes(item.objectiveId)).length;
}

function compile(inputs: VerifiedPlanningInputs): PlanningOutput {
  const limits = inputs.effectivePlanningLimits;
  const pack = inputs.contextPack;
  const context = planningContext(inputs);
  if (inputs.assessment.body.risk.requiredGateIds.length > 0
    && (!inputs.evaluationProfile
      || inputs.evaluationProfile.gates.length !== inputs.assessment.body.risk.requiredGateIds.length)) {
    return withoutCandidates(blocked("PLAN_VERIFIER_UNAVAILABLE"));
  }
  const assessed = inputs.assessment.body.decision;
  if (assessed.kind === "clarify") {
    const decision = PlanDecisionV1.safeParse({ schemaVersion: 1, status: "clarify", candidateDigests: [],
      reasonCodes: ["PLAN_CLARIFICATION_REQUIRED"], questions: [assessed.question] });
    return decision.success ? withoutCandidates(decision.data) : withoutCandidates(blocked("PLAN_INPUT_INTEGRITY_FAILED"));
  }
  if (assessed.kind === "deny") return withoutCandidates(blocked("PLAN_SCOPE_BLOCKED"));
  if (assessed.kind === "defer") return withoutCandidates(blocked("PLAN_REQUIRED_EVIDENCE_MISSING"));
  if (assessed.kind === "partial" || assessed.kind === "restrict") {
    return withoutCandidates(blocked("PLAN_SCOPE_BLOCKED"));
  }
  const admittedObjectives = new Set(context.authorizedObjectiveIds);
  if ((inputs.assessment.body.objectiveRelationships ?? []).some((relationship) => relationship.kind === "depends_on"
    && admittedObjectives.has(relationship.objectiveId))) {
    // Cross-objective prerequisite edges are represented in the assessment contract, but the current compiler
    // does not yet guarantee that a reviewed recipe materializes and verifies each prerequisite artifact.
    return withoutCandidates(blocked("PLAN_RECIPE_UNAVAILABLE"));
  }
  const taskFamilyList = [...new Set(inputs.assessment.body.objectives
    .filter((objective) => context.authorizedObjectiveIds.includes(objective.id))
    .map((objective) => objective.family))].sort(compareId);
  const deterministic = selectedRecipe(inputs, "deterministic", taskFamilyList);
  const sequential = selectedRecipe(inputs, "sequential", taskFamilyList);
  const parallel = selectedRecipe(inputs, "parallel", taskFamilyList);
  const direct = selectedRecipe(inputs, "direct", taskFamilyList);
  const directScopes = assessed.kind === "conditional"
    ? assessed.branches.map((branch) => branch.allowedIds.filter((id) => context.authorizedObjectiveIds.includes(id)))
    : [context.authorizedObjectiveIds];
  const oneRequiredDeliverableEach = directScopes.length > 0 && directScopes.every((objectiveIds) => {
    if (objectiveIds.length !== 1) return false;
    const deliverables = context.requiredDeliverables.filter((item) => item.objectiveId === objectiveIds[0]);
    return deliverables.length === 1 && deliverables[0]!.mandatory;
  });
  const strategy = selectPlanningStrategyV1({
    disposition: inputs.contextPack.body.disposition === "blocked" ? "blocked" : "allowed",
    ...(inputs.contextPack.body.disposition === "blocked" ? { blockingReason: "PLAN_REQUIRED_EVIDENCE_MISSING" } : {}),
    fullCoverageRequired: inputs.contextPack.body.disposition === "needs_segmented_plan",
    coverageManifestVerified: inputs.contextPack.body.coverageManifest?.digest === inputs.contextPack.body.coverageManifestDigest,
    boundedRereadAvailable: false,
    deterministicRecipeAvailable: deterministic !== null,
    independentDeliverableCount: explicitlyIndependentDeliverableCountV1(inputs, context),
    // Dependent objectives were rejected above until a qualified cross-objective sequential compiler is available.
    materialDependenciesExist: false,
    directContextFits: pack.body.disposition === "ready" && oneRequiredDeliverableEach,
    candidateSelectionEnabled: false,
    candidateSelectionQualified: false,
  });
  const selected = strategy.status === "selected"
    ? strategy.strategy === "deterministic" ? deterministic
      : strategy.strategy === "parallel" ? parallel
      : strategy.strategy === "sequential" ? sequential
        : strategy.strategy === "direct" ? direct : null
    : null;
  if (strategy.status !== "selected" || !selected) {
    return withoutCandidates(blocked(strategy.reasonCode ?? "PLAN_RECIPE_UNAVAILABLE"));
  }
  const planRequest = request(inputs, selected);
  if (assessed.kind === "conditional") {
    if (inputs.contextPack.body.disposition === "partial") {
      return withoutCandidates(blocked("PLAN_REQUIRED_EVIDENCE_MISSING"));
    }
    const result = constructGuardedPlanBundleFromVerifiedInputsV1(planRequest, inputs.assessment, inputs.contextPack,
      context, inputs.recipeCatalog, { policy: limits, admission: limits, deployment: limits });
    if (!result.ok) return withoutCandidates(blocked(result.reasonCodes[0] ?? "PLAN_GRAPH_INVALID"));
    return { decision: result.decision, candidates: result.candidates };
  }
  const result = constructPlanFromVerifiedInputsV1(planRequest, inputs.assessment, inputs.contextPack,
    context, inputs.recipeCatalog, { policy: limits, admission: limits, deployment: limits });
  if (!result.ok) return withoutCandidates(blocked(result.reasonCodes[0] ?? "PLAN_GRAPH_INVALID"));
  if (inputs.contextPack.body.disposition === "partial") {
    const omissionReasons = result.candidate.body.omittedObjectiveIds.map((objectiveId) => {
      const gaps = inputs.contextPack.body.coverage.filter((item) => item.objectiveId === objectiveId && item.state !== "present");
      if (gaps.length === 0) return null;
      const code = gaps.some((item) => item.state === "overflow") ? "PLAN_COVERAGE_OVERFLOW" : "PLAN_REQUIRED_EVIDENCE_MISSING";
      return { objectiveId, code };
    });
    if (omissionReasons.some((item) => item === null)) {
      return withoutCandidates(blocked("PLAN_INPUT_INTEGRITY_FAILED"));
    }
    const decision = PlanDecisionV1.safeParse({ schemaVersion: 1, status: "partial",
      candidateDigests: [result.candidate.digest],
      continuedObjectiveIds: result.candidate.body.continuedObjectiveIds,
      omittedObjectiveIds: result.candidate.body.omittedObjectiveIds,
      omissionReasons,
    });
    return decision.success ? { decision: decision.data, candidates: [result.candidate] }
      : withoutCandidates(blocked("PLAN_INPUT_INTEGRITY_FAILED"));
  }
  const decision = PlanDecisionV1.safeParse({ schemaVersion: 1, status: "prepared", candidateDigests: [result.candidate.digest] });
  return decision.success ? { decision: decision.data, candidates: [result.candidate] }
    : withoutCandidates(blocked("PLAN_INPUT_INTEGRITY_FAILED"));
}

async function fail(pool: Pool, workerId: string, claim: z.infer<typeof PlanningJobClaimV1>, reason: string): Promise<void> {
  await pool.query("select private.fail_planning_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text,$6::boolean)",
    [workerId, claim.workspaceId, claim.planningJobId, claim.fence, reason, false]);
}

function postgresCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/** Claims, validates, compiles and persists one fenced plan. */
export async function processOnePlanningJob(pool: Pool, workerId: string, deploymentLimits: PlanningLimits): Promise<boolean> {
  await pool.query("select private.reap_expired_planning_jobs($1::integer)", [20]);
  const claimed = await pool.query<{ job: unknown }>("select private.claim_planning_job($1::uuid,$2::integer) as job", [workerId, LEASE_SECONDS]);
  const rawClaim = claimed.rows[0]?.job;
  if (rawClaim === null || rawClaim === undefined) return false;
  const parsed = PlanningJobClaimV1.safeParse(rawClaim);
  if (!parsed.success) throw new Error("PLANNING_CLAIM_INVALID");
  const claim = parsed.data;
  try {
    const read = await pool.query<{ inputs: unknown }>("select private.read_planning_inputs($1::uuid,$2::uuid,$3::uuid,$4::bigint) as inputs",
      [workerId, claim.workspaceId, claim.planningJobId, claim.fence]);
    const profileRead = await pool.query<{ profile: unknown }>(
      "select private.read_planning_evaluation_profile_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as profile",
      [workerId, claim.workspaceId, claim.planningJobId, claim.fence]);
    const validated = validatePlanningInputsReadV1(claim, read.rows[0]?.inputs, deploymentLimits,
      profileRead.rows[0]?.profile ?? null);
    if (!validated.ok) {
      await fail(pool, workerId, claim, validated.reason === "PLANNING_LIMITS_UNAVAILABLE" ? "PLANNING_LIMITS_UNAVAILABLE" : "PLANNING_INPUT_REJECTED");
      console.error(JSON.stringify({ level: "error", event: "planning_input_rejected", runId: claim.runId, reason: validated.reason }));
      return true;
    }
    const output = compile(validated.inputs);
    if (validated.inputs.contextPack.body.disposition === "partial" && output.decision.status !== "partial") {
      await fail(pool, workerId, claim, "PLANNING_PARTIAL_CANDIDATE_UNAVAILABLE");
      console.error(JSON.stringify({ level: "error", event: "planning_partial_candidate_unavailable", runId: claim.runId,
        decisionStatus: output.decision.status,
        reasonCode: "reasonCodes" in output.decision ? output.decision.reasonCodes[0] : "PARTIAL_CANDIDATE_NOT_COMPILED" }));
      return true;
    }
    const decisionCanonical = Buffer.from(canonicalJson(output.decision), "utf8");
    const candidates = output.candidates.map((candidate) => ({ ...candidate, canonicalBody: canonicalJson(candidate.body) }));
    const published = await pool.query<{ decision: unknown }>(
      "select private.publish_planning_decision($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::jsonb,$6::bytea,$7::jsonb) as decision",
      [workerId, claim.workspaceId, claim.planningJobId, claim.fence, output.decision, decisionCanonical, candidates]);
    const receipt = Receipt.safeParse(published.rows[0]?.decision);
    if (!receipt.success || receipt.data.runId !== claim.runId || receipt.data.laneId !== claim.laneId
      || receipt.data.stageGeneration !== Number(claim.stageGeneration) || receipt.data.status !== output.decision.status
      || receipt.data.candidateCount !== candidates.length) throw new Error("PLANNING_PUBLISH_RECEIPT_INVALID");
    console.info(JSON.stringify({ level: "info", event: "planning_decision_published", runId: claim.runId,
      laneId: claim.laneId, decisionId: receipt.data.decisionId, status: receipt.data.status,
      candidateCount: receipt.data.candidateCount, routeQueued: receipt.data.routeQueued }));
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "PLANNING_WORKER_FAILURE";
    if (message === "LEASE_LOST") {
      console.info(JSON.stringify({ level: "info", event: "planning_lease_lost", runId: claim.runId }));
      return true;
    }
    if (postgresCode(error) !== "P0001") throw error;
    await fail(pool, workerId, claim, "PLANNING_PROCESSING_FAILED");
    console.error(JSON.stringify({ level: "error", event: "planning_job_failed", runId: claim.runId,
      databaseReason: message.replace(/[^A-Z0-9_:-]/gi, "_").slice(0, 80) }));
    return true;
  }
}
