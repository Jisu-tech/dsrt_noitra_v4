import { canonicalJson, digestJson } from "@noitra/admission";
import { validateAssessmentV1 } from "@noitra/assessment";
import { validateContextPackV1 } from "@noitra/context";
import {
  AssessmentV1,
  PlanBodyV1,
  PlanCandidateV1,
  PlanDecisionV1,
  PlanReasonCodeV1,
  EffectivePlanningLimitsV1,
  PlanningLimitsV1,
  EvaluationProfilePinV1,
  TaskFamilyV1,
  ResourceBoundV1,
  LocalOperationDefinitionV1,
  type PlanBodyV1 as PlanBody,
  type PlanCandidateV1 as PlanCandidate,
  type PlanDecisionV1 as PlanDecision,
  type PlanReasonCodeV1 as PlanReasonCode,
  type PlanNodeV1,
  type AssessmentV1 as Assessment,
  type PlanningLimitsV1 as PlanningLimitsShape,
} from "@noitra/contracts/v1";
import { z } from "zod";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const NonNegative = z.number().int().min(0).max(2_147_483_647);
const Positive = z.number().int().min(1).max(2_147_483_647);
const SortedIds = z.array(Id).max(128).refine((ids) => new Set(ids).size === ids.length);
const NonEmptySortedIds = z.array(Id).min(1).max(128).refine((ids) => new Set(ids).size === ids.length);

export const TrustedRecipeStepV1 = z.strictObject({
  id: Id,
  kind: z.enum(["read_evidence", "local_transform", "generate", "verify", "render", "assemble", "select"]),
  outputSchemaRefs: z.array(Id).min(1).max(16).refine((ids) => new Set(ids).size === ids.length),
  maxLimits: ResourceBoundV1,
  crossObjectiveAssembly: z.boolean(),
  localOperation: LocalOperationDefinitionV1.optional(),
  recipeInstructions: z.string().min(1).max(4096).optional(),
}).superRefine((step, context) => {
  if (step.localOperation !== undefined && (step.kind !== "assemble" || step.outputSchemaRefs.length !== 1)) {
    context.addIssue({ code: "custom", path: ["localOperation"],
      message: "A registered local operation must be an assemble step with exactly one declared output schema." });
  }
  if (step.recipeInstructions !== undefined
    && (step.kind !== "generate" || new TextEncoder().encode(step.recipeInstructions).byteLength > 8192)) {
    context.addIssue({ code: "custom", path: ["recipeInstructions"],
      message: "Recipe instructions are limited to generated nodes and 8192 UTF-8 bytes." });
  }
});

export const RecipePlanNodeTemplateV1 = z.strictObject({
  key: z.string().min(1).max(32).regex(/^[a-z][a-z0-9_-]*$/),
  stepId: Id,
  binding: z.enum(["scope", "objective", "deliverable", "gate"]),
  sourceBindings: z.array(z.enum(["task", "fragments", "segments"])).max(3),
  dependsOnKeys: SortedIds,
  outputs: z.array(z.strictObject({ port: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/), schemaRef: Id })).min(1).max(16),
  capabilityRequirementIds: SortedIds,
  limits: ResourceBoundV1,
  finalOutputPort: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/).optional(),
  required: z.boolean(),
});

export const RecipeGraphTemplateV1 = z.strictObject({
  id: Id,
  revision: Id,
  strategy: z.enum(["direct", "deterministic", "parallel", "sequential", "segmented", "candidate_selection"]),
  nodes: z.array(RecipePlanNodeTemplateV1).min(1).max(16),
});

export const PlanConstructionRequestV1 = z.strictObject({
  recipeId: Id,
  recipeRevision: Id,
  templateId: Id,
  templateRevision: Id,
  strategy: z.enum(["direct", "deterministic", "parallel", "sequential", "segmented", "candidate_selection"]),
  continuedObjectiveIds: SortedIds,
  omittedObjectiveIds: SortedIds,
  predecessorDigest: Digest.optional(),
  conditionalBranchIndex: z.number().int().min(0).max(1).optional(),
});

export const RecipeV1 = z.strictObject({
  id: Id,
  revision: Id,
  state: z.enum(["approved", "retired", "revoked"]),
  priority: z.number().int().min(0).max(1_000_000),
  modes: z.array(z.enum(["work", "war_soul", "war_noitra"])).min(1).max(3),
  lanes: z.array(z.enum(["soul", "noitra"])).min(1).max(2),
  taskFamilies: z.array(TaskFamilyV1).min(1).max(12).refine((items) => new Set(items).size === items.length).optional(),
  strategies: z.array(z.enum(["direct", "deterministic", "parallel", "sequential", "segmented", "candidate_selection"])).min(1).max(6),
  steps: z.array(TrustedRecipeStepV1).min(1).max(16),
  templates: z.array(RecipeGraphTemplateV1).max(6).optional(),
});

/**
 * Closed set of recipe node kinds currently admitted into plans. `verify` is a
 * declarative gate node consumed by the separate verifier pipeline; it is not
 * dispatched by the model-serving worker. Model and local operation nodes
 * still require their registered serving handlers.
 */
export const PLANNING_SUPPORTED_RECIPE_STEP_KINDS_V1 = ["assemble", "generate", "verify"] as const;

export const RecipeCatalogV1 = z.strictObject({
  schemaVersion: z.literal(1),
  revision: Id,
  digest: Digest,
  recipes: z.array(RecipeV1).max(128),
});

export const PlanningContextV1 = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["soul", "noitra"]),
  intakeDigest: Digest,
  assessmentDigest: Digest,
  contextPackDigest: Digest,
  scopeDigest: Digest,
  policyRevision: Id,
  assessmentPolicyRevision: Id,
  contextPolicyRevision: Id,
  recipeCatalogRevision: Id,
  authorizedObjectiveIds: SortedIds,
  mandatoryObjectiveIds: SortedIds,
  requiredDeliverables: z.array(z.strictObject({
    id: Id,
    objectiveId: Id,
    mandatory: z.boolean(),
  })).max(128),
  mandatoryGates: z.array(z.strictObject({
    id: Id,
    deliverableIds: NonEmptySortedIds,
  })).max(128),
  evaluationProfile: EvaluationProfilePinV1.nullable().optional(),
  authorizedFragments: z.array(z.strictObject({ id: Id, objectiveIds: NonEmptySortedIds })).max(512),
  authorizedSegments: z.array(z.strictObject({ id: Id, objectiveIds: NonEmptySortedIds })).max(512),
  approvedCrossObjectiveAssemblyStepRefs: SortedIds,
  allowedCrossObjectiveDeliverableIds: SortedIds,
  eligibleRecipeRefs: SortedIds,
  eligibleTemplateRefs: SortedIds,
  liveRevocations: z.array(z.strictObject({ recipeId: Id, revision: Id })).max(128),
  capabilityRequirementScopes: z.array(z.strictObject({ requirementId: Id, objectiveIds: NonEmptySortedIds })).max(32),
  eligibleCapabilityRequirementIds: SortedIds,
  allowedSchemaRefs: SortedIds.min(1),
  coverageManifestDigest: Digest.optional(),
  allowPartial: z.boolean(),
});

export const StrategyEvidenceV1 = z.strictObject({
  disposition: z.enum(["blocked", "clarify", "allowed"]),
  blockingReason: PlanReasonCodeV1.optional(),
  clarificationReason: PlanReasonCodeV1.optional(),
  fullCoverageRequired: z.boolean(),
  coverageManifestVerified: z.boolean(),
  boundedRereadAvailable: z.boolean(),
  deterministicRecipeAvailable: z.boolean(),
  independentDeliverableCount: z.number().int().min(0).max(128),
  materialDependenciesExist: z.boolean(),
  directContextFits: z.boolean(),
  candidateSelectionEnabled: z.boolean(),
  candidateSelectionQualified: z.boolean(),
});

export type PlanningLimits = PlanningLimitsShape;
export type PlanningContext = z.infer<typeof PlanningContextV1>;
export type RecipeCatalog = z.infer<typeof RecipeCatalogV1>;
export type Recipe = z.infer<typeof RecipeV1>;
export type RecipeGraphTemplate = z.infer<typeof RecipeGraphTemplateV1>;
export type TrustedRecipeStep = z.infer<typeof TrustedRecipeStepV1>;
export type PlanningStrategyResultV1 = {
  status: "selected" | "blocked" | "clarify";
  strategy?: PlanBody["strategy"];
  reasonCode?: PlanReasonCode;
};
export type CompilePlanResultV1 =
  | { ok: true; candidate: PlanCandidate; resourceBytes: number; compileDurationMs: number; overSoftDeadline: boolean }
  | { ok: false; reasonCodes: PlanReasonCode[]; compileDurationMs: number };

const Issue = {
  invalid: "PLAN_GRAPH_INVALID",
  integrity: "PLAN_INPUT_INTEGRITY_FAILED",
  scope: "PLAN_SCOPE_BLOCKED",
  evidence: "PLAN_REQUIRED_EVIDENCE_MISSING",
  coverage: "PLAN_COVERAGE_OVERFLOW",
  mode: "PLAN_MODE_INELIGIBLE",
  capacity: "PLAN_CAPACITY_UNVERIFIED",
  verifier: "PLAN_VERIFIER_UNAVAILABLE",
  recipe: "PLAN_RECIPE_UNAVAILABLE",
  resources: "PLAN_RESOURCE_CAP_EXCEEDED",
} as const satisfies Record<string, PlanReasonCode>;

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

function isSorted(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}

function canonicalSize(value: unknown): number {
  return new TextEncoder().encode(canonicalJson(value)).byteLength;
}

function canonicalDigest(value: unknown): string {
  return digestJson(value);
}

export function digestRecipeCatalogV1(catalog: Omit<RecipeCatalog, "digest">): string {
  return canonicalDigest(catalog);
}

function templateDependenciesAreAcyclic(nodes: readonly z.infer<typeof RecipePlanNodeTemplateV1>[]): boolean {
  const keys = new Set(nodes.map((node) => node.key));
  const indegree = new Map(nodes.map((node) => [node.key, node.dependsOnKeys.length]));
  const outgoing = new Map(nodes.map((node) => [node.key, [] as string[]]));
  for (const node of nodes) for (const dependency of node.dependsOnKeys) {
    if (!keys.has(dependency) || dependency === node.key) return false;
    outgoing.get(dependency)!.push(node.key);
  }
  const ready = [...indegree].filter(([, degree]) => degree === 0).map(([key]) => key).sort();
  let visited = 0;
  while (ready.length > 0) {
    const key = ready.shift()!;
    visited += 1;
    for (const dependent of outgoing.get(key)!.sort()) {
      const nextDegree = indegree.get(dependent)! - 1;
      indegree.set(dependent, nextDegree);
      if (nextDegree === 0) {
        ready.push(dependent);
        ready.sort();
      }
    }
  }
  return visited === nodes.length;
}

export function validateRecipeCatalogV1(value: unknown): RecipeCatalog | null {
  const parsed = RecipeCatalogV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  if (canonicalDigest(body) !== digest) return null;
  const recipeKeys = parsed.data.recipes.map((recipe) => `${recipe.id}@${recipe.revision}`);
  if (new Set(recipeKeys).size !== recipeKeys.length) return null;
  for (const recipe of parsed.data.recipes) {
    const stepIds = recipe.steps.map((step) => step.id);
    if (new Set(stepIds).size !== stepIds.length) return null;
    if (!isSorted(recipe.modes) || !isSorted(recipe.lanes) || !isSorted(recipe.strategies)) return null;
    if (recipe.taskFamilies && !isSorted(recipe.taskFamilies)) return null;
    if (recipe.steps.some((step) => !isSorted(step.outputSchemaRefs))) return null;
    if (recipe.steps.some((step, index) => index > 0 && recipe.steps[index - 1]!.id >= step.id)) return null;
    if (recipe.steps.some((step) => step.crossObjectiveAssembly && step.kind !== "assemble")) return null;
    if (recipe.steps.some((step) => step.localOperation !== undefined && step.kind !== "assemble")) return null;
    if (recipe.steps.some((step) => step.kind === "generate" && (step.maxLimits.maxDispatches === 0 || step.maxLimits.maxOutputTokens === 0))) return null;
    if (
      recipe.steps.some(
        (step) =>
          !PLANNING_SUPPORTED_RECIPE_STEP_KINDS_V1.includes(
            step.kind as (typeof PLANNING_SUPPORTED_RECIPE_STEP_KINDS_V1)[number],
          ) ||
          (step.kind === "assemble" && step.localOperation === undefined),
      )
    )
      return null;
    if (recipe.templates) {
      const templateIds = recipe.templates.map((template) => template.id);
      const templateStrategies = recipe.templates.map((template) => template.strategy);
      if (new Set(templateIds).size !== templateIds.length || new Set(templateStrategies).size !== templateStrategies.length
        || recipe.templates.some((template, index) => index > 0 && recipe.templates![index - 1]!.id >= template.id)
        || recipe.strategies.some((strategy) => !templateStrategies.includes(strategy))) return null;
      for (const template of recipe.templates) {
        if (template.nodes.some((node, index) => index > 0 && template.nodes[index - 1]!.key >= node.key)
          || new Set(template.nodes.map((node) => node.key)).size !== template.nodes.length
          || !templateDependenciesAreAcyclic(template.nodes)
          || (template.strategy === "parallel" && template.nodes.some((node) => node.binding === "scope"))) return null;
        for (const node of template.nodes) {
          const step = recipe.steps.find((candidate) => candidate.id === node.stepId);
          if (!step || node.outputs.some((output, index) => index > 0 && node.outputs[index - 1]!.port >= output.port)
            || new Set(node.outputs.map((output) => output.port)).size !== node.outputs.length
            || node.outputs.some((output) => !step.outputSchemaRefs.includes(output.schemaRef))
            || node.limits.maxMaterializedBytes > step.maxLimits.maxMaterializedBytes
            || node.limits.maxOutputTokens > step.maxLimits.maxOutputTokens
            || node.limits.maxDispatches > step.maxLimits.maxDispatches
            || node.limits.maxAttempts > step.maxLimits.maxAttempts
            || node.limits.maxWallMs > step.maxLimits.maxWallMs
            || node.dependsOnKeys.some((key) => !template.nodes.some((item) => item.key === key) || key === node.key)
            || node.sourceBindings.some((source, index) => index > 0 && node.sourceBindings[index - 1]! >= source)
            || node.capabilityRequirementIds.some((id) => !isSorted(node.capabilityRequirementIds) || !id)
            || (template.strategy === "parallel" && step.crossObjectiveAssembly)
            || (node.finalOutputPort !== undefined && (!node.outputs.some((output) => output.port === node.finalOutputPort)
              || node.binding === "gate"))
            || (node.binding === "gate" && step.kind !== "verify")
            || (step.kind === "verify" && node.binding !== "gate")
            || (node.sourceBindings.includes("segments") && template.strategy !== "segmented")) return null;
        }
      }
    }
    const verificationSteps = recipe.steps.filter((step) => step.kind === "verify");
    if (verificationSteps.some((step) => !recipe.templates?.some((template) =>
      template.nodes.some((node) => node.stepId === step.id && node.binding === "gate")))) return null;
  }
  if (parsed.data.recipes.some((recipe, index) => index > 0 && (
    parsed.data.recipes[index - 1]!.priority > recipe.priority
    || parsed.data.recipes[index - 1]!.priority === recipe.priority && (
      parsed.data.recipes[index - 1]!.id > recipe.id
      || parsed.data.recipes[index - 1]!.id === recipe.id && parsed.data.recipes[index - 1]!.revision >= recipe.revision
    )
  ))) return null;
  return parsed.data;
}

export function selectPlanningStrategyV1(input: unknown): PlanningStrategyResultV1 {
  const parsed = StrategyEvidenceV1.safeParse(input);
  if (!parsed.success) return { status: "blocked", reasonCode: Issue.integrity };
  const evidence = parsed.data;
  if (evidence.disposition === "blocked") return { status: "blocked", reasonCode: evidence.blockingReason ?? Issue.scope };
  if (evidence.disposition === "clarify") return { status: "clarify", reasonCode: evidence.clarificationReason ?? "PLAN_CLARIFICATION_REQUIRED" };
  if (evidence.fullCoverageRequired && (!evidence.coverageManifestVerified || !evidence.boundedRereadAvailable)) {
    return { status: "blocked", reasonCode: evidence.coverageManifestVerified ? Issue.coverage : Issue.evidence };
  }
  if (evidence.fullCoverageRequired) return { status: "selected", strategy: "segmented" };
  if (evidence.deterministicRecipeAvailable) return { status: "selected", strategy: "deterministic" };
  if (evidence.independentDeliverableCount > 1 && !evidence.materialDependenciesExist) return { status: "selected", strategy: "parallel" };
  if (evidence.materialDependenciesExist) return { status: "selected", strategy: "sequential" };
  if (evidence.directContextFits) return { status: "selected", strategy: "direct" };
  if (evidence.candidateSelectionEnabled && evidence.candidateSelectionQualified) return { status: "selected", strategy: "candidate_selection" };
  return { status: "blocked", reasonCode: Issue.capacity };
}

type ValidationState = { codes: Set<PlanReasonCode> };
function addIssue(state: ValidationState, code: PlanReasonCode): void { state.codes.add(code); }

function effectiveLimits(value: z.infer<typeof EffectivePlanningLimitsV1>): PlanningLimits {
  const keys = Object.keys(value.policy) as Array<keyof PlanningLimits>;
  const output = {} as PlanningLimits;
  for (const key of keys) output[key] = Math.min(value.policy[key], value.admission[key], value.deployment[key]) as never;
  return output;
}

/** Resolve policy, admission, and deployment caps with the same minimum rule used by the compiler. */
export function deriveEffectivePlanningLimitsV1(value: unknown):
  | { ok: true; limits: PlanningLimits }
  | { ok: false; reason: "PLANNING_LIMITS_INVALID" } {
  const parsed = EffectivePlanningLimitsV1.safeParse(value);
  return parsed.success
    ? { ok: true, limits: effectiveLimits(parsed.data) }
    : { ok: false, reason: "PLANNING_LIMITS_INVALID" };
}

function safeNumber(value: bigint): number | null {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER) || value > 2_147_483_647n) return null;
  return Number(value);
}

function fitsBound(candidate: number, upper: number): boolean { return candidate <= upper; }

export function compilePlanCandidateV1(
  bodyValue: unknown,
  contextValue: unknown,
  catalogValue: unknown,
  limitsValue: unknown,
): CompilePlanResultV1 {
  const startedAt = process.hrtime.bigint();
  const elapsedMs = () => Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
  const state: ValidationState = { codes: new Set() };
  const bodyResult = PlanBodyV1.safeParse(bodyValue);
  const contextResult = PlanningContextV1.safeParse(contextValue);
  const catalog = validateRecipeCatalogV1(catalogValue);
  const limitsResult = EffectivePlanningLimitsV1.safeParse(limitsValue);
  if (!bodyResult.success || !contextResult.success || !catalog || !limitsResult.success) {
    addIssue(state, Issue.integrity);
    return { ok: false, reasonCodes: [...state.codes], compileDurationMs: elapsedMs() };
  }
  const body = bodyResult.data;
  const context = contextResult.data;
  const limits = effectiveLimits(limitsResult.data);

  if (body.mode !== context.mode || body.lane !== context.lane || body.intakeDigest !== context.intakeDigest
    || body.assessmentDigest !== context.assessmentDigest || body.contextPackDigest !== context.contextPackDigest
    || body.scopeDigest !== context.scopeDigest || body.policyRevision !== context.policyRevision
    || body.recipeCatalogRevision !== context.recipeCatalogRevision || catalog.revision !== context.recipeCatalogRevision) {
    addIssue(state, Issue.integrity);
  }
  if ((body.mode === "work" && body.lane !== "noitra") || (body.mode === "war_soul" && body.lane !== "soul")
    || (body.mode === "war_noitra" && body.lane !== "noitra")) addIssue(state, Issue.mode);
  if (!isSorted(body.continuedObjectiveIds) || !isSorted(body.omittedObjectiveIds)) addIssue(state, Issue.invalid);
  if (!isSorted(context.authorizedObjectiveIds) || !isSorted(context.mandatoryObjectiveIds)
    || !isSorted(context.eligibleCapabilityRequirementIds) || !isSorted(context.allowedSchemaRefs)
    || !isSorted(context.approvedCrossObjectiveAssemblyStepRefs) || !isSorted(context.allowedCrossObjectiveDeliverableIds)
    || !isSorted(context.eligibleRecipeRefs) || !isSorted(context.eligibleTemplateRefs)
    || !isSorted(context.liveRevocations.map((item) => `${item.recipeId}@${item.revision}`))) addIssue(state, Issue.integrity);
  if (new Set(context.liveRevocations.map((item) => `${item.recipeId}@${item.revision}`)).size !== context.liveRevocations.length) addIssue(state, Issue.integrity);
  if (context.capabilityRequirementScopes.some((item, index) =>
    index > 0 && context.capabilityRequirementScopes[index - 1]!.requirementId >= item.requirementId)
    || context.capabilityRequirementScopes.some((item) => !isSorted(item.objectiveIds)
      || item.objectiveIds.some((id) => !context.authorizedObjectiveIds.includes(id)))
    || canonicalJson(uniqueSorted(context.capabilityRequirementScopes.map((item) => item.requirementId)))
      !== canonicalJson(context.eligibleCapabilityRequirementIds)) addIssue(state, Issue.integrity);

  const authorized = new Set(context.authorizedObjectiveIds);
  const continued = new Set(body.continuedObjectiveIds);
  const omitted = new Set(body.omittedObjectiveIds);
  if (body.continuedObjectiveIds.some((id) => !authorized.has(id)) || body.omittedObjectiveIds.some((id) => !authorized.has(id))
    || [...continued].some((id) => omitted.has(id))
    || [...authorized].some((id) => !continued.has(id) && !omitted.has(id))
    || context.mandatoryObjectiveIds.some((id) => !continued.has(id))) addIssue(state, Issue.scope);
  if ((continued.size < authorized.size || omitted.size > 0) && !context.allowPartial) addIssue(state, Issue.scope);

  const deliverableById = new Map(context.requiredDeliverables.map((deliverable) => [deliverable.id, deliverable]));
  if (new Set(context.requiredDeliverables.map((deliverable) => deliverable.id)).size !== context.requiredDeliverables.length
    || context.requiredDeliverables.some((item, index) => index > 0 && context.requiredDeliverables[index - 1]!.id >= item.id)
    || context.mandatoryGates.some((item, index) => index > 0 && context.mandatoryGates[index - 1]!.id >= item.id)
    || context.mandatoryGates.some((gate) => !isSorted(gate.deliverableIds))
    || context.requiredDeliverables.some((deliverable) => !authorized.has(deliverable.objectiveId))
    || context.mandatoryGates.some((gate) => gate.deliverableIds.some((id) => !deliverableById.has(id)))) addIssue(state, Issue.integrity);
  for (const refs of [context.authorizedFragments, context.authorizedSegments]) {
    if (new Set(refs.map((ref) => ref.id)).size !== refs.length
      || refs.some((ref) => !isSorted(ref.objectiveIds) || ref.objectiveIds.some((id) => !authorized.has(id)))) addIssue(state, Issue.integrity);
  }
  for (const field of ["authorizedFragments", "authorizedSegments"] as const) {
    const refs = context[field];
    if (refs.some((ref, index) => index > 0 && refs[index - 1]!.id >= ref.id)) addIssue(state, Issue.integrity);
  }
  const recipeMatches = catalog.recipes.filter((recipe) => recipe.revision === body.recipeRevision
    && recipe.state === "approved" && recipe.modes.includes(body.mode) && recipe.lanes.includes(body.lane)
    && context.eligibleRecipeRefs.includes(`${recipe.id}@${recipe.revision}`)
    && recipe.strategies.includes(body.strategy)
    && !context.liveRevocations.some((revocation) => revocation.recipeId === recipe.id && revocation.revision === recipe.revision));
  if (!context.eligibleTemplateRefs.includes(`${body.templateId}@${body.templateRevision}`)) addIssue(state, Issue.recipe);
  const stepIndex = new Map<string, { recipe: Recipe; step: z.infer<typeof TrustedRecipeStepV1> }>();
  for (const recipe of recipeMatches) for (const step of recipe.steps) stepIndex.set(`${recipe.id}@${recipe.revision}#${step.id}`, { recipe, step });
  const usedRecipes = new Set<string>();
  const stepByNode = new Map<string, z.infer<typeof TrustedRecipeStepV1>>();
  for (const node of body.nodes) {
    const trusted = stepIndex.get(node.recipeStepRef);
    if (!trusted || trusted.step.kind !== node.kind) { addIssue(state, Issue.recipe); continue; }
    if (canonicalJson(node.localOperation ?? null) !== canonicalJson(trusted.step.localOperation ?? null)
      || canonicalJson(node.recipeInstructions ?? null) !== canonicalJson(trusted.step.recipeInstructions ?? null)
      || (trusted.step.localOperation !== undefined && node.outputs.length !== 1)) addIssue(state, Issue.recipe);
    usedRecipes.add(`${trusted.recipe.id}@${trusted.recipe.revision}`);
    stepByNode.set(node.id, trusted.step);
    if (node.limits.maxMaterializedBytes > trusted.step.maxLimits.maxMaterializedBytes
      || node.limits.maxOutputTokens > trusted.step.maxLimits.maxOutputTokens
      || node.limits.maxDispatches > trusted.step.maxLimits.maxDispatches
      || node.limits.maxAttempts > trusted.step.maxLimits.maxAttempts
      || node.limits.maxWallMs > trusted.step.maxLimits.maxWallMs) addIssue(state, Issue.resources);
    if (node.outputs.some((output) => !trusted.step.outputSchemaRefs.includes(output.schemaRef)
      || !context.allowedSchemaRefs.includes(output.schemaRef))) addIssue(state, Issue.invalid);
    if (node.objectiveIds.some((id) => !continued.has(id))
      || node.deliverableIds.some((id) => !deliverableById.has(id)
        || !continued.has(deliverableById.get(id)?.objectiveId ?? ""))
      || node.capabilityRequirementIds.some((id) => {
        const scope = context.capabilityRequirementScopes.find((item) => item.requirementId === id);
        return !scope || scope.objectiveIds.some((objectiveId) => !node.objectiveIds.includes(objectiveId));
      })) addIssue(state, Issue.scope);
    if (!isSorted(node.objectiveIds) || !isSorted(node.deliverableIds) || !isSorted(node.dependsOn)
      || !isSorted(node.capabilityRequirementIds) || !isSorted(node.requiredGateIds)) addIssue(state, Issue.invalid);
    if (node.outputs.some((item, index) => index > 0 && node.outputs[index - 1]!.port >= item.port)) addIssue(state, Issue.invalid);
    const inputKeys = node.inputs.map((input) => input.kind === "task" ? `0:${input.intakeDigest}`
      : input.kind === "fragment" ? `1:${input.fragmentId}:${input.objectiveId}`
        : input.kind === "segment" ? `2:${input.segmentId}:${input.objectiveId}`
          : `3:${input.producerId}:${input.port}:${input.schemaRef}`);
    if (!isSorted(inputKeys)) addIssue(state, Issue.invalid);
  }
  if (usedRecipes.size !== 1 || recipeMatches.length === 0) addIssue(state, Issue.recipe);
  if (recipeMatches.some((recipe) => recipe.revision !== body.recipeRevision)) addIssue(state, Issue.recipe);

  const nodeById = new Map<string, PlanNodeV1>();
  for (const node of body.nodes) {
    if (nodeById.has(node.id) || !/^[a-z][a-z0-9_-]*\.[0-9]{2}$/.test(node.id)) addIssue(state, Issue.invalid);
    nodeById.set(node.id, node);
  }
  if (nodeById.size !== body.nodes.length) addIssue(state, Issue.invalid);

  const outputByKey = new Map<string, string>();
  for (const node of body.nodes) {
    for (const output of node.outputs) {
      const key = `${node.id}\u0000${output.port}`;
      if (outputByKey.has(key)) addIssue(state, Issue.invalid);
      outputByKey.set(key, output.schemaRef);
    }
  }

  const dependencies = new Map<string, Set<string>>();
  let edgeCount = 0;
  const usedSegmentIds = new Set<string>();
  for (const node of body.nodes) {
    const incoming = new Set<string>();
    for (const input of node.inputs) {
      if (input.kind === "task" && input.intakeDigest !== body.intakeDigest) addIssue(state, Issue.integrity);
      if (input.kind === "fragment" || input.kind === "segment") {
        const reference = input.kind === "fragment"
          ? context.authorizedFragments.find((item) => item.id === input.fragmentId)
          : context.authorizedSegments.find((item) => item.id === input.segmentId);
        if (!continued.has(input.objectiveId) || !node.objectiveIds.includes(input.objectiveId)
          || !reference || node.objectiveIds.some((id) => !reference.objectiveIds.includes(id))) addIssue(state, Issue.scope);
        if (input.kind === "segment") {
          usedSegmentIds.add(input.segmentId);
          if (body.strategy !== "segmented") addIssue(state, Issue.coverage);
        }
      }
      if (input.kind !== "edge") continue;
      edgeCount += 1;
      const producer = nodeById.get(input.producerId);
      const schema = outputByKey.get(`${input.producerId}\u0000${input.port}`);
      if (!producer || producer.id === node.id || schema !== input.schemaRef || !context.allowedSchemaRefs.includes(input.schemaRef)) {
        addIssue(state, Issue.invalid);
      }
      if (producer && node.objectiveIds.some((id) => !producer.objectiveIds.includes(id))) {
        const trustedStep = stepByNode.get(node.id);
        if (!trustedStep?.crossObjectiveAssembly || !context.approvedCrossObjectiveAssemblyStepRefs.includes(node.recipeStepRef)
          || node.deliverableIds.some((id) => !context.allowedCrossObjectiveDeliverableIds.includes(id))) addIssue(state, Issue.scope);
      }
      incoming.add(input.producerId);
    }
    const declared = uniqueSorted([...incoming]);
    if (declared.length !== node.dependsOn.length || declared.some((id, index) => id !== node.dependsOn[index])) addIssue(state, Issue.invalid);
    if (incoming.size > limits.maxFanIn) addIssue(state, Issue.resources);
    dependencies.set(node.id, incoming);
  }
  if (edgeCount > limits.maxEdges || body.nodes.length > limits.maxNodes) addIssue(state, Issue.resources);

  const finalPortKey = new Set<string>();
  const finalByDeliverable = new Map<string, string>();
  for (const finalPort of body.finalPorts) {
    const key = `${finalPort.deliverableId}\u0000${finalPort.nodeId}\u0000${finalPort.port}`;
    if (finalPortKey.has(key) || finalByDeliverable.has(finalPort.deliverableId) || !deliverableById.has(finalPort.deliverableId)) addIssue(state, Issue.invalid);
    finalPortKey.add(key);
    const node = nodeById.get(finalPort.nodeId);
    if (!node || !node.deliverableIds.includes(finalPort.deliverableId) || !node.outputs.some((output) => output.port === finalPort.port)) addIssue(state, Issue.invalid);
    else finalByDeliverable.set(finalPort.deliverableId, finalPort.nodeId);
  }
  const finalPortOrder = body.finalPorts.map((port) => `${port.deliverableId}\u0000${port.nodeId}\u0000${port.port}`);
  if (!isSorted(finalPortOrder)) addIssue(state, Issue.invalid);
  const requiredDeliverableIds = context.requiredDeliverables.filter((item) => item.mandatory && continued.has(item.objectiveId)).map((item) => item.id);
  if (requiredDeliverableIds.some((id) => !finalByDeliverable.has(id))) addIssue(state, Issue.evidence);
  for (const objectiveId of body.continuedObjectiveIds) {
    const hasFinal = body.finalPorts.some((port) => finalByDeliverable.has(port.deliverableId)
      && deliverableById.get(port.deliverableId)?.objectiveId === objectiveId);
    if (!hasFinal) addIssue(state, Issue.evidence);
  }

  const requiredGateMap = new Map(context.mandatoryGates.map((gate) => [gate.id, gate]));
  if (requiredGateMap.size !== context.mandatoryGates.length) addIssue(state, Issue.integrity);
  if (body.mandatoryChecks.some((check, index) => index > 0 && body.mandatoryChecks[index - 1]!.gateId >= check.gateId)) addIssue(state, Issue.invalid);
  const checkByGate = new Map(body.mandatoryChecks.map((check) => [check.gateId, check]));
  if (checkByGate.size !== body.mandatoryChecks.length) addIssue(state, Issue.invalid);
  for (const gate of context.mandatoryGates) {
    const check = checkByGate.get(gate.id);
    if (!check) { addIssue(state, Issue.verifier); continue; }
    const checkNode = nodeById.get(check.nodeId);
    const targetNodes = uniqueSorted(gate.deliverableIds
      .filter((deliverableId) => continued.has(deliverableById.get(deliverableId)?.objectiveId ?? ""))
      .map((deliverableId) => finalByDeliverable.get(deliverableId) ?? "").filter(Boolean));
    if (check.targetIds.length !== targetNodes.length || check.targetIds.some((id, index) => id !== targetNodes[index])
      || !checkNode || checkNode.kind !== "verify" || !checkNode.requiredGateIds.includes(gate.id)
      || targetNodes.length === 0 || targetNodes.includes(check.nodeId)
      || targetNodes.some((targetId) => !dependencies.get(check.nodeId)?.has(targetId))) addIssue(state, Issue.verifier);
  }
  for (const check of body.mandatoryChecks) if (!requiredGateMap.has(check.gateId)) addIssue(state, Issue.invalid);
  for (const node of body.nodes) for (const gateId of node.requiredGateIds) {
    if (checkByGate.get(gateId)?.nodeId !== node.id) addIssue(state, Issue.verifier);
  }
  for (const gate of requiredGateMap.values()) {
    const affected = [...gate.deliverableIds].some((id) => finalByDeliverable.has(id));
    if (affected && !checkByGate.has(gate.id)) addIssue(state, Issue.verifier);
  }

  const indegree = new Map<string, number>(body.nodes.map((node) => [node.id, dependencies.get(node.id)?.size ?? 0]));
  const outgoing = new Map<string, string[]>(body.nodes.map((node) => [node.id, []]));
  for (const [consumer, producers] of dependencies) for (const producer of producers) {
    if (!outgoing.has(producer)) { addIssue(state, Issue.invalid); continue; }
    outgoing.get(producer)!.push(consumer);
  }
  const ready = uniqueSorted([...indegree].filter(([, degree]) => degree === 0).map(([id]) => id));
  const order: string[] = [];
  const depth = new Map<string, number>();
  while (ready.length) {
    const current = ready.shift()!;
    order.push(current);
    depth.set(current, 1 + Math.max(0, ...[...(dependencies.get(current) ?? [])].map((id) => depth.get(id) ?? 0)));
    for (const consumer of outgoing.get(current) ?? []) {
      const remaining = (indegree.get(consumer) ?? 0) - 1;
      indegree.set(consumer, remaining);
      if (remaining === 0) { ready.push(consumer); ready.sort((a, b) => a < b ? -1 : a > b ? 1 : 0); }
    }
  }
  if (order.length !== body.nodes.length) addIssue(state, Issue.invalid);
  if (order.length === body.nodes.length && order.some((id, index) => body.nodes[index]?.id !== id)) addIssue(state, Issue.invalid);
  const longestPath = Math.max(0, ...depth.values());
  if (longestPath > limits.maxLongestPath) addIssue(state, Issue.resources);

  const reachable = new Set<string>();
  const pending = [...new Set([...body.finalPorts.map((item) => item.nodeId), ...body.mandatoryChecks.map((item) => item.nodeId)])];
  while (pending.length) {
    const id = pending.pop()!;
    if (reachable.has(id) || !nodeById.has(id)) continue;
    reachable.add(id);
    pending.push(...(dependencies.get(id) ?? []));
  }
  if (reachable.size !== body.nodes.length) addIssue(state, Issue.invalid);

  if (body.strategy === "segmented") {
    const requiredSegmentIds = context.authorizedSegments
      .filter((segment) => segment.objectiveIds.some((id) => continued.has(id)))
      .map((segment) => segment.id);
    if (!context.coverageManifestDigest || body.coverageManifestDigest !== context.coverageManifestDigest
      || requiredSegmentIds.length === 0 || requiredSegmentIds.length > limits.maxCoverageSegments
      || usedSegmentIds.size !== requiredSegmentIds.length
      || requiredSegmentIds.some((id) => !usedSegmentIds.has(id))) addIssue(state, Issue.coverage);
  }
  if (body.strategy !== "segmented" && body.coverageManifestDigest) addIssue(state, Issue.invalid);

  let bytes = 0n;
  let tokens = 0n;
  let dispatchAttempts = 0n;
  let wallMs = 0n;
  for (const node of body.nodes) {
    const multiplier = BigInt(node.limits.maxAttempts);
    bytes += BigInt(node.limits.maxMaterializedBytes) * multiplier;
    tokens += BigInt(node.limits.maxOutputTokens) * multiplier;
    dispatchAttempts += BigInt(node.limits.maxDispatches) * multiplier;
    wallMs += BigInt(node.limits.maxWallMs) * multiplier;
  }
  const maxMaterializedBytes = safeNumber(bytes);
  const maxOutputTokens = safeNumber(tokens);
  const maxDispatchAttempts = safeNumber(dispatchAttempts);
  const maxWallMs = safeNumber(wallMs);
  if (maxMaterializedBytes === null || maxOutputTokens === null || maxDispatchAttempts === null || maxWallMs === null) addIssue(state, Issue.resources);
  if (maxMaterializedBytes !== null && !fitsBound(maxMaterializedBytes, limits.maxMaterializedBytes)
    || maxOutputTokens !== null && !fitsBound(maxOutputTokens, limits.maxOutputTokens)
    || maxDispatchAttempts !== null && !fitsBound(maxDispatchAttempts, limits.maxProviderDispatchAttempts)
    || maxWallMs !== null && !fitsBound(maxWallMs, limits.maxWallMs)) addIssue(state, Issue.resources);

  const bodyJsonBytes = canonicalSize(body);
  if (bodyJsonBytes > limits.maxPlanBodyBytes) addIssue(state, Issue.resources);
  if (elapsedMs() > limits.compileHardMs) addIssue(state, Issue.resources);
  if (state.codes.size) return { ok: false, reasonCodes: [...state.codes].sort(), compileDurationMs: elapsedMs() };

  const digest = canonicalDigest(body);
  const candidate = PlanCandidateV1.parse({
    schemaVersion: 1,
    digest,
    body,
    resourceUpperBound: { maxMaterializedBytes, maxOutputTokens, maxDispatchAttempts, maxWallMs },
  });
  const candidateBytes = canonicalSize(candidate);
  const compileDurationMs = elapsedMs();
  if (candidateBytes > limits.maxPlanArtifactsBytes || compileDurationMs > limits.compileHardMs) return { ok: false, reasonCodes: [Issue.resources], compileDurationMs };
  return { ok: true, candidate, resourceBytes: candidateBytes, compileDurationMs, overSoftDeadline: compileDurationMs > limits.compileSoftMs };
}

type TemplateBinding = {
  key: string;
  objectiveIds: string[];
  deliverableIds: string[];
  gateId?: string;
};

/** Build a plan only from a digest-pinned, approved recipe template and trusted projections. */
export function constructPlanCandidateV1(
  requestValue: unknown,
  contextValue: unknown,
  catalogValue: unknown,
  limitsValue: unknown,
): CompilePlanResultV1 {
  const startedAt = process.hrtime.bigint();
  const elapsedMs = () => Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
  const requestResult = PlanConstructionRequestV1.safeParse(requestValue);
  const contextResult = PlanningContextV1.safeParse(contextValue);
  const catalog = validateRecipeCatalogV1(catalogValue);
  const limitsResult = EffectivePlanningLimitsV1.safeParse(limitsValue);
  if (!requestResult.success || !contextResult.success || !catalog || !limitsResult.success) {
    return { ok: false, reasonCodes: [Issue.integrity], compileDurationMs: elapsedMs() };
  }
  const request = requestResult.data;
  const context = contextResult.data;
  const recipe = catalog.recipes.find((item) => item.id === request.recipeId && item.revision === request.recipeRevision);
  if (!recipe || recipe.state !== "approved" || !recipe.strategies.includes(request.strategy)
    || !recipe.modes.includes(context.mode) || !recipe.lanes.includes(context.lane)
    || !context.eligibleRecipeRefs.includes(`${recipe.id}@${recipe.revision}`)
    || context.recipeCatalogRevision !== catalog.revision
    || context.liveRevocations.some((item) => item.recipeId === recipe.id && item.revision === recipe.revision)) {
    return { ok: false, reasonCodes: [Issue.recipe], compileDurationMs: elapsedMs() };
  }
  const template = recipe.templates?.find((item) => item.id === request.templateId
    && item.revision === request.templateRevision && item.strategy === request.strategy);
  if (!template || !context.eligibleTemplateRefs.includes(`${template.id}@${template.revision}`)) {
    return { ok: false, reasonCodes: [Issue.recipe], compileDurationMs: elapsedMs() };
  }

  const authorized = new Set(context.authorizedObjectiveIds);
  const continued = new Set(request.continuedObjectiveIds);
  const omitted = new Set(request.omittedObjectiveIds);
  const scopeInvalid = !isSorted(request.continuedObjectiveIds) || !isSorted(request.omittedObjectiveIds)
    || request.continuedObjectiveIds.some((id) => !authorized.has(id))
    || request.omittedObjectiveIds.some((id) => !authorized.has(id))
    || [...continued].some((id) => omitted.has(id))
    || [...authorized].some((id) => !continued.has(id) && !omitted.has(id))
    || context.mandatoryObjectiveIds.some((id) => !continued.has(id))
    || ((continued.size < authorized.size || omitted.size > 0) && !context.allowPartial);
  if (scopeInvalid) return { ok: false, reasonCodes: [Issue.scope], compileDurationMs: elapsedMs() };
  if (request.strategy === "segmented" && !context.coverageManifestDigest) {
    return { ok: false, reasonCodes: [Issue.coverage], compileDurationMs: elapsedMs() };
  }

  const deliverables = context.requiredDeliverables.filter((item) => continued.has(item.objectiveId));
  const deliverableById = new Map(deliverables.map((item) => [item.id, item]));
  const stepById = new Map(recipe.steps.map((step) => [step.id, step]));
  const instances = new Map<string, { node: PlanNodeV1; binding: TemplateBinding; templateKey: string }[]>();
  const nodeById = new Map<string, PlanNodeV1>();
  const finalPorts: PlanBody["finalPorts"] = [];
  const gateTargets = new Map<string, Set<string>>();

  const bindingsFor = (nodeTemplate: z.infer<typeof RecipePlanNodeTemplateV1>): TemplateBinding[] => {
    if (nodeTemplate.binding === "scope") return [{ key: "scope", objectiveIds: [...continued].sort(), deliverableIds: deliverables.map((item) => item.id).sort() }];
    if (nodeTemplate.binding === "objective") return [...continued].sort().map((objectiveId) => ({
      key: `objective:${objectiveId}`, objectiveIds: [objectiveId],
      deliverableIds: deliverables.filter((item) => item.objectiveId === objectiveId).map((item) => item.id).sort(),
    }));
    if (nodeTemplate.binding === "deliverable") return deliverables.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map((item) => ({
      key: `deliverable:${item.id}`, objectiveIds: [item.objectiveId], deliverableIds: [item.id],
    }));
    return context.mandatoryGates.filter((gate) => gate.deliverableIds.some((id) => deliverableById.has(id)))
      .map((gate) => {
        const gateDeliverables = gate.deliverableIds.filter((id) => deliverableById.has(id)).sort();
        return { key: `gate:${gate.id}`, gateId: gate.id, deliverableIds: gateDeliverables,
          objectiveIds: uniqueSorted(gateDeliverables.map((id) => deliverableById.get(id)!.objectiveId)) };
      });
  };

  for (const nodeTemplate of template.nodes) {
    const step = stepById.get(nodeTemplate.stepId);
    if (!step) return { ok: false, reasonCodes: [Issue.recipe], compileDurationMs: elapsedMs() };
    const bindings = bindingsFor(nodeTemplate);
    const entries: { node: PlanNodeV1; binding: TemplateBinding; templateKey: string }[] = [];
    for (const [index, binding] of bindings.entries()) {
      const nodeId = `${nodeTemplate.key}.${String(index + 1).padStart(2, "0")}`;
      const inputs: PlanNodeV1["inputs"] = [];
      if (nodeTemplate.sourceBindings.includes("task")) inputs.push({ kind: "task", intakeDigest: context.intakeDigest });
      if (nodeTemplate.sourceBindings.includes("fragments")) {
        for (const objectiveId of binding.objectiveIds) for (const fragment of context.authorizedFragments) {
          if (fragment.objectiveIds.includes(objectiveId)) inputs.push({ kind: "fragment", fragmentId: fragment.id, objectiveId });
        }
      }
      if (nodeTemplate.sourceBindings.includes("segments")) {
        for (const objectiveId of binding.objectiveIds) for (const segment of context.authorizedSegments) {
          if (segment.objectiveIds.includes(objectiveId)) inputs.push({ kind: "segment", segmentId: segment.id, objectiveId });
        }
      }
      const node: PlanNodeV1 = {
        id: nodeId,
        kind: step.kind,
        recipeStepRef: `${recipe.id}@${recipe.revision}#${step.id}`,
        ...(step.localOperation === undefined ? {} : { localOperation: step.localOperation }),
        ...(step.recipeInstructions === undefined ? {} : { recipeInstructions: step.recipeInstructions }),
        objectiveIds: binding.objectiveIds,
        deliverableIds: binding.deliverableIds,
        dependsOn: [],
        inputs,
        outputs: nodeTemplate.outputs,
        capabilityRequirementIds: nodeTemplate.capabilityRequirementIds,
        requiredGateIds: binding.gateId ? [binding.gateId] : [],
        limits: nodeTemplate.limits,
        required: nodeTemplate.required,
      };
      if (nodeTemplate.finalOutputPort) for (const deliverableId of binding.deliverableIds) {
        finalPorts.push({ deliverableId, nodeId, port: nodeTemplate.finalOutputPort });
      }
      if (binding.gateId) gateTargets.set(binding.gateId, new Set());
      entries.push({ node, binding, templateKey: nodeTemplate.key });
      nodeById.set(nodeId, node);
    }
    instances.set(nodeTemplate.key, entries);
  }

  const outputsByNodePort = new Map<string, string>();
  for (const node of nodeById.values()) for (const output of node.outputs) outputsByNodePort.set(`${node.id}\u0000${output.port}`, output.schemaRef);
  for (const nodeTemplate of template.nodes) {
    const consumers = instances.get(nodeTemplate.key) ?? [];
    for (const consumer of consumers) {
      const producerEntries = nodeTemplate.dependsOnKeys.flatMap((key) => instances.get(key) ?? [])
        .filter((producer) => producer.node.objectiveIds.some((id) => consumer.node.objectiveIds.includes(id)));
      const automaticGateProducers = consumer.binding.gateId
        ? [...finalPorts].filter((port) => context.mandatoryGates.find((gate) => gate.id === consumer.binding.gateId)?.deliverableIds.includes(port.deliverableId))
          .map((port) => ({ node: nodeById.get(port.nodeId)!, binding: { key: "", objectiveIds: [], deliverableIds: [] }, templateKey: "" }))
        : [];
      for (const producer of producerEntries) for (const output of producer.node.outputs) {
        consumer.node.inputs.push({ kind: "edge", producerId: producer.node.id, port: output.port, schemaRef: output.schemaRef });
      }
      for (const producer of automaticGateProducers) {
        const finalPort = finalPorts.find((port) => port.nodeId === producer.node.id
          && context.mandatoryGates.find((gate) => gate.id === consumer.binding.gateId)?.deliverableIds.includes(port.deliverableId));
        if (!finalPort) continue;
        const schemaRef = outputsByNodePort.get(`${producer.node.id}\u0000${finalPort.port}`);
        if (schemaRef) consumer.node.inputs.push({ kind: "edge", producerId: producer.node.id, port: finalPort.port, schemaRef });
        gateTargets.get(consumer.binding.gateId!)?.add(producer.node.id);
      }
      const deps = uniqueSorted(consumer.node.inputs.filter((input) => input.kind === "edge").map((input) => input.producerId));
      consumer.node.dependsOn = deps;
      const inputKey = (input: PlanNodeV1["inputs"][number]) => input.kind === "task" ? `0:${input.intakeDigest}`
        : input.kind === "fragment" ? `1:${input.fragmentId}:${input.objectiveId}`
          : input.kind === "segment" ? `2:${input.segmentId}:${input.objectiveId}`
            : `3:${input.producerId}:${input.port}:${input.schemaRef}`;
      const uniqueInputs = new Map(consumer.node.inputs.map((input) => [inputKey(input), input]));
      consumer.node.inputs = [...uniqueInputs.values()];
      consumer.node.inputs.sort((a, b) => inputKey(a) < inputKey(b) ? -1 : inputKey(a) > inputKey(b) ? 1 : 0);
    }
  }

  const mandatoryChecks: PlanBody["mandatoryChecks"] = [];
  for (const [gateId, targetIds] of gateTargets) {
    const gateNode = [...nodeById.values()].find((node) => node.requiredGateIds.includes(gateId));
    if (gateNode) mandatoryChecks.push({ gateId, nodeId: gateNode.id, targetIds: [...targetIds].sort() });
  }
  const bodyResult = PlanBodyV1.safeParse({
    schemaVersion: 1,
    mode: context.mode,
    lane: context.lane,
    intakeDigest: context.intakeDigest,
    assessmentDigest: context.assessmentDigest,
    contextPackDigest: context.contextPackDigest,
    scopeDigest: context.scopeDigest,
    policyRevision: context.policyRevision,
    recipeCatalogRevision: context.recipeCatalogRevision,
    recipeRevision: recipe.revision,
    templateId: template.id,
    templateRevision: template.revision,
    strategy: request.strategy,
    nodes: [...nodeById.values()],
    finalPorts: finalPorts.sort((a, b) => {
      const left = `${a.deliverableId}\u0000${a.nodeId}\u0000${a.port}`;
      const right = `${b.deliverableId}\u0000${b.nodeId}\u0000${b.port}`;
      return left < right ? -1 : left > right ? 1 : 0;
    }),
    mandatoryChecks: mandatoryChecks.sort((a, b) => a.gateId < b.gateId ? -1 : a.gateId > b.gateId ? 1 : 0),
    ...(context.evaluationProfile ? { evaluationProfile: {
      ...context.evaluationProfile,
      gates: context.evaluationProfile.gates.filter((gate) => gate.objectiveIds.some((id) => continued.has(id))),
    } } : {}),
    continuedObjectiveIds: request.continuedObjectiveIds,
    omittedObjectiveIds: request.omittedObjectiveIds,
    ...(request.strategy === "segmented" ? { coverageManifestDigest: context.coverageManifestDigest } : {}),
    ...(request.predecessorDigest ? { predecessorDigest: request.predecessorDigest } : {}),
  });
  if (!bodyResult.success) return { ok: false, reasonCodes: [Issue.invalid], compileDurationMs: elapsedMs() };

  // Stable Kahn order gives the validator and downstream executor one canonical node sequence.
  const byId = new Map(bodyResult.data.nodes.map((node) => [node.id, node]));
  const indegree = new Map(bodyResult.data.nodes.map((node) => [node.id, node.dependsOn.length]));
  const outgoing = new Map(bodyResult.data.nodes.map((node) => [node.id, [] as string[]]));
  for (const node of bodyResult.data.nodes) for (const producerId of node.dependsOn) outgoing.get(producerId)?.push(node.id);
  const ready = uniqueSorted([...indegree].filter(([, degree]) => degree === 0).map(([id]) => id));
  const ordered: PlanNodeV1[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    ordered.push(byId.get(id)!);
    for (const consumerId of outgoing.get(id) ?? []) {
      indegree.set(consumerId, indegree.get(consumerId)! - 1);
      if (indegree.get(consumerId) === 0) { ready.push(consumerId); ready.sort(); }
    }
  }
  if (ordered.length !== bodyResult.data.nodes.length) return { ok: false, reasonCodes: [Issue.invalid], compileDurationMs: elapsedMs() };
  return compilePlanCandidateV1({ ...bodyResult.data, nodes: ordered }, context, catalog, limitsValue);
}

function scopePlanningContextToObjectives(
  planningContext: PlanningContext,
  objectiveIds: string[],
): PlanningContext {
  const objectiveSet = new Set(objectiveIds);
  const deliverables = planningContext.requiredDeliverables.filter((item) => objectiveSet.has(item.objectiveId));
  const deliverableIds = new Set(deliverables.map((item) => item.id));
  return {
    ...planningContext,
    authorizedObjectiveIds: objectiveIds,
    mandatoryObjectiveIds: planningContext.mandatoryObjectiveIds.filter((id) => objectiveSet.has(id)),
    requiredDeliverables: deliverables,
    mandatoryGates: planningContext.mandatoryGates.flatMap((gate) => {
      const targets = gate.deliverableIds.filter((id) => deliverableIds.has(id));
      return targets.length ? [{ ...gate, deliverableIds: targets }] : [];
    }),
    evaluationProfile: planningContext.evaluationProfile == null ? planningContext.evaluationProfile : {
      ...planningContext.evaluationProfile,
      gates: planningContext.evaluationProfile.gates.flatMap((gate) => {
        const objectives = gate.objectiveIds.filter((id) => objectiveSet.has(id));
        return objectives.length ? [{ ...gate, objectiveIds: objectives }] : [];
      }),
    },
    authorizedFragments: planningContext.authorizedFragments.flatMap((fragment) => {
      const visibleObjectives = fragment.objectiveIds.filter((id) => objectiveSet.has(id));
      return visibleObjectives.length ? [{ ...fragment, objectiveIds: visibleObjectives }] : [];
    }),
    authorizedSegments: planningContext.authorizedSegments.flatMap((segment) => {
      const segmentObjectives = segment.objectiveIds.filter((id) => objectiveSet.has(id));
      return segmentObjectives.length ? [{ ...segment, objectiveIds: segmentObjectives }] : [];
    }),
    allowedCrossObjectiveDeliverableIds: planningContext.allowedCrossObjectiveDeliverableIds.filter((id) => deliverableIds.has(id)),
    capabilityRequirementScopes: planningContext.capabilityRequirementScopes.flatMap((scope) => {
      const scopeObjectives = scope.objectiveIds.filter((id) => objectiveSet.has(id));
      return scopeObjectives.length === scope.objectiveIds.length ? [scope] : [];
    }),
    eligibleCapabilityRequirementIds: planningContext.capabilityRequirementScopes
      .filter((scope) => scope.objectiveIds.every((id) => objectiveSet.has(id)))
      .map((scope) => scope.requirementId),
    allowPartial: false,
  };
}

/** Bind planning inputs to the exact verified N4-03 assessment and N4-04 context pack. */
export function constructPlanFromVerifiedInputsV1(
  requestValue: unknown,
  assessmentValue: unknown,
  contextPackValue: unknown,
  planningContextValue: unknown,
  catalogValue: unknown,
  limitsValue: unknown,
): CompilePlanResultV1 {
  const request = PlanConstructionRequestV1.safeParse(requestValue);
  const context = PlanningContextV1.safeParse(planningContextValue);
  const assessmentResult = validateAssessmentV1(assessmentValue);
  const contextPackResult = validateContextPackV1(contextPackValue);
  if (!request.success || !context.success || !assessmentResult.ok || !contextPackResult.ok) {
    return { ok: false, reasonCodes: [Issue.integrity], compileDurationMs: 0 };
  }
  const planContext = context.data;
  const assessment = assessmentResult.assessment;
  const pack = contextPackResult.pack;
  const decision = assessment.body.decision;
  let assessmentAllowedObjectiveIds: string[];
  if (decision.kind === "proceed" || decision.kind === "proceed_with_assumption") assessmentAllowedObjectiveIds = decision.allowedIds;
  else if (decision.kind === "partial" || decision.kind === "restrict") assessmentAllowedObjectiveIds = decision.allowedIds;
  else if (decision.kind === "conditional") {
    if (request.data.conditionalBranchIndex === undefined || request.data.conditionalBranchIndex >= decision.branches.length) {
      return { ok: false, reasonCodes: ["PLAN_CLARIFICATION_REQUIRED"], compileDurationMs: 0 };
    }
    assessmentAllowedObjectiveIds = decision.branches.flatMap((branch) => branch.allowedIds);
  } else if (decision.kind === "clarify") {
    return { ok: false, reasonCodes: ["PLAN_CLARIFICATION_REQUIRED"], compileDurationMs: 0 };
  } else if (decision.kind === "defer") {
    return { ok: false, reasonCodes: [Issue.evidence], compileDurationMs: 0 };
  } else {
    return { ok: false, reasonCodes: [Issue.scope], compileDurationMs: 0 };
  }
  if (decision.kind !== "conditional" && request.data.conditionalBranchIndex !== undefined) {
    return { ok: false, reasonCodes: [Issue.integrity], compileDurationMs: 0 };
  }
  assessmentAllowedObjectiveIds = uniqueSorted(assessmentAllowedObjectiveIds);
  const assessmentAllowed = new Set(assessmentAllowedObjectiveIds);
  const permittedObjectiveIds = uniqueSorted(pack.body.admittedObjectiveIds);
  if (permittedObjectiveIds.length === 0 || permittedObjectiveIds.some((id) => !assessmentAllowed.has(id))) {
    return { ok: false, reasonCodes: [Issue.scope], compileDurationMs: 0 };
  }
  const derivedDeliverables = assessment.body.objectives.filter((objective) => permittedObjectiveIds.includes(objective.id))
    .flatMap((objective) => objective.deliverables.map((deliverable) => ({
      id: deliverable.id, objectiveId: objective.id, mandatory: deliverable.required,
    })))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const expectedFragments = pack.body.fragments.map((fragment) => ({
    id: fragment.fragmentId, objectiveIds: uniqueSorted(fragment.visibleToObjectiveIds),
  })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const expectedSegments = (pack.body.coverageManifest?.segments ?? []).map((segment) => ({
    id: segment.id, objectiveIds: uniqueSorted(segment.objectiveIds),
  })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const expectedGates = uniqueSorted(assessment.body.risk.requiredGateIds);
  const actualGates = uniqueSorted(planContext.mandatoryGates.map((gate) => gate.id));
  const expectedCapabilityIds = uniqueSorted(assessment.body.requirements
    .filter((requirement) => requirement.required && permittedObjectiveIds.includes(requirement.objectiveId))
    .map((requirement) => requirement.id));
  const expectedCapabilityScopes = assessment.body.requirements
    .filter((requirement) => requirement.required && permittedObjectiveIds.includes(requirement.objectiveId))
    .map((requirement) => ({ requirementId: requirement.id, objectiveIds: [requirement.objectiveId] }))
    .sort((left, right) => left.requirementId < right.requirementId ? -1 : left.requirementId > right.requirementId ? 1 : 0);
  if (assessment.digest !== planContext.assessmentDigest || assessment.digest !== pack.body.assessmentDigest
    || assessment.body.intakeDigest !== planContext.intakeDigest || assessment.body.intakeDigest !== pack.body.intakeDigest
    || assessment.body.lane !== planContext.lane || pack.body.lane !== planContext.lane
    || pack.digest !== planContext.contextPackDigest || pack.body.scopeDigest !== planContext.scopeDigest
    || assessment.body.policyRevision !== planContext.assessmentPolicyRevision
    || pack.body.policyRevision !== planContext.contextPolicyRevision
    || canonicalJson(permittedObjectiveIds) !== canonicalJson(uniqueSorted(planContext.authorizedObjectiveIds))
    || canonicalJson(uniqueSorted(request.data.continuedObjectiveIds)) !== canonicalJson(uniqueSorted(pack.body.continuedObjectiveIds))
    || canonicalJson(derivedDeliverables) !== canonicalJson(planContext.requiredDeliverables.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    || canonicalJson(expectedFragments) !== canonicalJson(planContext.authorizedFragments.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    || canonicalJson(expectedSegments) !== canonicalJson(planContext.authorizedSegments.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    || canonicalJson(expectedGates) !== canonicalJson(actualGates)
    || canonicalJson(expectedCapabilityIds) !== canonicalJson(uniqueSorted(planContext.eligibleCapabilityRequirementIds))
    || canonicalJson(expectedCapabilityScopes) !== canonicalJson(planContext.capabilityRequirementScopes)
    || (pack.body.coverageManifestDigest ?? undefined) !== planContext.coverageManifestDigest) {
    return { ok: false, reasonCodes: [Issue.integrity], compileDurationMs: 0 };
  }
  if (pack.body.disposition === "blocked") return { ok: false, reasonCodes: [Issue.evidence], compileDurationMs: 0 };
  if (pack.body.disposition === "needs_segmented_plan" && request.data.strategy !== "segmented") {
    return { ok: false, reasonCodes: [Issue.coverage], compileDurationMs: 0 };
  }
  if (decision.kind !== "conditional") return constructPlanCandidateV1(request.data, planContext, catalogValue, limitsValue);

  const branch = decision.branches[request.data.conditionalBranchIndex!]!;
  const branchObjectiveIds = uniqueSorted(branch.allowedIds.filter((id) => permittedObjectiveIds.includes(id)));
  if (branchObjectiveIds.length === 0) return { ok: false, reasonCodes: [Issue.scope], compileDurationMs: 0 };
  const branchContext = scopePlanningContextToObjectives(planContext, branchObjectiveIds);
  const { conditionalBranchIndex: _conditionalBranchIndex, ...baseRequest } = request.data;
  return constructPlanCandidateV1({
    ...baseRequest,
    continuedObjectiveIds: branchObjectiveIds,
    omittedObjectiveIds: [],
  }, branchContext, catalogValue, limitsValue);
}

export type GuardedPlanBundleResultV1 =
  | { ok: true; decision: PlanDecision; candidates: PlanCandidate[] }
  | { ok: false; reasonCodes: PlanReasonCode[] };

/** Compile each assessed conditional branch into a private candidate under a clarify decision. */
export function constructGuardedPlanBundleFromVerifiedInputsV1(
  requestValue: unknown,
  assessmentValue: unknown,
  contextPackValue: unknown,
  planningContextValue: unknown,
  catalogValue: unknown,
  limitsValue: unknown,
): GuardedPlanBundleResultV1 {
  const assessmentResult = validateAssessmentV1(assessmentValue);
  if (!assessmentResult.ok) return { ok: false, reasonCodes: [Issue.integrity] };
  const assessment = assessmentResult.assessment;
  const conditionalDecision = assessment.body.decision;
  if (conditionalDecision.kind !== "conditional") return { ok: false, reasonCodes: [Issue.integrity] };
  const parsedRequest = PlanConstructionRequestV1.safeParse(requestValue);
  if (!parsedRequest.success || parsedRequest.data.conditionalBranchIndex !== undefined) {
    return { ok: false, reasonCodes: [Issue.integrity] };
  }
  const candidatesByDigest = new Map<string, PlanCandidate>();
  const guardedBranches: Array<{
    branchId: string;
    condition: string;
    allowedObjectiveIds: string[];
    eligibleCapabilityRequirementIds: string[];
    candidateDigest: string;
  }> = [];
  for (const [index, branch] of conditionalDecision.branches.entries()) {
    const result = constructPlanFromVerifiedInputsV1({
      ...parsedRequest.data,
      conditionalBranchIndex: index,
    }, assessment, contextPackValue, planningContextValue, catalogValue, limitsValue);
    if (!result.ok) return { ok: false, reasonCodes: result.reasonCodes };
    const branchCapabilityIds = uniqueSorted(assessment.body.requirements
      .filter((requirement) => requirement.required && result.candidate.body.continuedObjectiveIds.includes(requirement.objectiveId))
      .map((requirement) => requirement.id));
    candidatesByDigest.set(result.candidate.digest, result.candidate);
    guardedBranches.push({
      branchId: `branch.${index}`,
      condition: branch.condition,
      allowedObjectiveIds: result.candidate.body.continuedObjectiveIds,
      eligibleCapabilityRequirementIds: branchCapabilityIds,
      candidateDigest: result.candidate.digest,
    });
  }
  const candidates = [...candidatesByDigest.values()].sort((left, right) => left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0);
  const decision = PlanDecisionV1.safeParse({
    schemaVersion: 1,
    status: "clarify",
    candidateDigests: candidates.map((candidate) => candidate.digest),
    reasonCodes: ["PLAN_CLARIFICATION_REQUIRED"],
    questions: ["Select the applicable task scope before work can continue."],
    guardedBranches,
  });
  if (!decision.success) return { ok: false, reasonCodes: [Issue.integrity] };
  return { ok: true, decision: decision.data, candidates };
}

export function validatePlanBundleV1(
  decisionValue: unknown,
  candidatesValue: unknown,
  contextValue: unknown,
  catalogValue: unknown,
  limitsValue: unknown,
): { ok: true; decision: PlanDecision; candidates: PlanCandidate[] } | { ok: false; reasonCodes: PlanReasonCode[] } {
  const decisionResult = PlanDecisionV1.safeParse(decisionValue);
  const candidateResults = z.array(PlanCandidateV1).max(3).safeParse(candidatesValue);
  const contextResult = PlanningContextV1.safeParse(contextValue);
  const limitsResult = EffectivePlanningLimitsV1.safeParse(limitsValue);
  const catalog = validateRecipeCatalogV1(catalogValue);
  const codes = new Set<PlanReasonCode>();
  if (!decisionResult.success || !candidateResults.success || !contextResult.success || !limitsResult.success || !catalog) {
    return { ok: false, reasonCodes: [Issue.integrity] };
  }
  const decision = decisionResult.data;
  const candidates = candidateResults.data;
  const limits = effectiveLimits(limitsResult.data);
  if (candidates.length > limits.maxCandidates) codes.add(Issue.resources);
  if (candidates.some((candidate, index) => index > 0 && candidates[index - 1]!.digest >= candidate.digest)) codes.add(Issue.invalid);
  if (decision.candidateDigests.length !== new Set(decision.candidateDigests).size
    || decision.candidateDigests.some((id, index) => index > 0 && decision.candidateDigests[index - 1]! >= id)) codes.add(Issue.invalid);
  const digestIndex = new Map(candidates.map((candidate) => [candidate.digest, candidate]));
  if (digestIndex.size !== candidates.length || decision.candidateDigests.length !== candidates.length
    || decision.candidateDigests.some((digest) => !digestIndex.has(digest))) codes.add(Issue.integrity);
  if ("reasonCodes" in decision && (new Set(decision.reasonCodes).size !== decision.reasonCodes.length
    || decision.reasonCodes.some((code, index) => index > 0 && decision.reasonCodes[index - 1]! >= code))) codes.add(Issue.invalid);

  let totalBytes = canonicalSize(decision);
  const validated: PlanCandidate[] = [];
  for (const candidate of candidates) {
    const guardedBranch = decision.status === "clarify"
      ? decision.guardedBranches?.find((branch) => branch.candidateDigest === candidate.digest)
      : undefined;
    const candidateContext = guardedBranch
      ? scopePlanningContextToObjectives(contextResult.data, guardedBranch.allowedObjectiveIds)
      : contextResult.data;
    if (guardedBranch && (canonicalJson(candidateContext.authorizedObjectiveIds) !== canonicalJson(guardedBranch.allowedObjectiveIds)
      || canonicalJson(candidateContext.eligibleCapabilityRequirementIds) !== canonicalJson(guardedBranch.eligibleCapabilityRequirementIds))) {
      codes.add(Issue.scope);
    }
    if (guardedBranch && (canonicalJson(candidate.body.continuedObjectiveIds) !== canonicalJson(guardedBranch.allowedObjectiveIds)
      || candidate.body.omittedObjectiveIds.length > 0)) codes.add(Issue.scope);
    const result = compilePlanCandidateV1(candidate.body, candidateContext, catalog, limitsResult.data);
    if (!result.ok) { for (const code of result.reasonCodes) codes.add(code); continue; }
    if (candidate.digest !== result.candidate.digest
      || canonicalJson(candidate.resourceUpperBound) !== canonicalJson(result.candidate.resourceUpperBound)) codes.add(Issue.integrity);
    totalBytes += result.resourceBytes;
    validated.push(result.candidate);
  }
  if (totalBytes > limits.maxPlanArtifactsBytes) codes.add(Issue.resources);

  if (decision.status === "prepared" || decision.status === "partial") {
    if (candidates.length === 0) codes.add(Issue.invalid);
    const first = candidates[0]?.body;
    for (const candidate of candidates) {
      if (first && (canonicalJson(candidate.body.continuedObjectiveIds) !== canonicalJson(first.continuedObjectiveIds)
        || canonicalJson(candidate.body.omittedObjectiveIds) !== canonicalJson(first.omittedObjectiveIds)
        || canonicalJson(candidate.body.finalPorts.map((port) => port.deliverableId).sort()) !== canonicalJson(first.finalPorts.map((port) => port.deliverableId).sort()))) codes.add(Issue.scope);
    }
    if (decision.status === "prepared" && candidates.some((candidate) => candidate.body.omittedObjectiveIds.length > 0)) codes.add(Issue.scope);
    if (decision.status === "partial") {
      if (!contextResult.data.allowPartial
        || canonicalJson(decision.continuedObjectiveIds) !== canonicalJson(first?.continuedObjectiveIds ?? [])
        || canonicalJson(decision.omittedObjectiveIds) !== canonicalJson(first?.omittedObjectiveIds ?? [])) codes.add(Issue.scope);
      const reasonIds = decision.omissionReasons.map((item) => item.objectiveId);
      if (new Set(reasonIds).size !== reasonIds.length
        || decision.omissionReasons.some((item, index) => index > 0 && decision.omissionReasons[index - 1]!.objectiveId >= item.objectiveId)
        || canonicalJson(uniqueSorted(reasonIds)) !== canonicalJson(uniqueSorted(decision.omittedObjectiveIds))) codes.add(Issue.evidence);
    }
  } else if (decision.status === "clarify" && decision.guardedBranches) {
    for (const branch of decision.guardedBranches) {
      if (!digestIndex.has(branch.candidateDigest)) codes.add(Issue.integrity);
      const candidate = digestIndex.get(branch.candidateDigest);
      if (candidate && (canonicalJson(candidate.body.continuedObjectiveIds) !== canonicalJson(branch.allowedObjectiveIds)
        || candidate.body.omittedObjectiveIds.length > 0)) codes.add(Issue.scope);
    }
  } else if (candidates.length !== 0 || decision.candidateDigests.length !== 0) codes.add(Issue.invalid);

  if (codes.size) return { ok: false, reasonCodes: [...codes].sort() };
  return { ok: true, decision, candidates: validated };
}
