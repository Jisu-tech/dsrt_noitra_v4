import { z } from "zod";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  AssessmentV1,
  ContextPackV1,
  ContextQueryPlanBodyV1,
  ContextQueryPlanV1,
  ContextScopeV1,
  type ContextQueryPlanV1 as ContextQueryPlanType,
  type ContextQueryVariantV1 as ContextQueryVariant,
  type ContextSourceVersionRefV1 as ContextSource,
  type RequirementV1,
  type SourceRefV1,
} from "@noitra/contracts/v1";
import { CONTEXT_RANKING_POLICY_V1 } from "./ranking.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const BuildInitialQueryPlanRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assessment: AssessmentV1,
  scope: ContextScopeV1,
});

const GapQueryRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assessment: AssessmentV1,
  scope: ContextScopeV1,
  plan: ContextQueryPlanV1,
  pack: ContextPackV1,
});

export type ContextQueryPlanResultV1 =
  | { ok: true; plan: ContextQueryPlanType }
  | { ok: false; reason: "INPUT_INVALID" | "ASSESSMENT_DIGEST_MISMATCH" | "SOURCE_SCOPE_INVALID" | "OBJECTIVE_NOT_AUTHORIZED" | "QUERY_PROVENANCE_MISSING" | "QUERY_LIMIT_EXCEEDED" | "PLAN_LIMIT_EXCEEDED" };

export type ContextGapQueryResultV1 =
  | { ok: true; plan: ContextQueryPlanType; addedObjectiveIds: string[] }
  | { ok: false; reason: "INPUT_INVALID" | "PLAN_BINDING_MISMATCH" | "PACK_BINDING_MISMATCH" | "QUERY_PROVENANCE_MISSING" | "QUERY_LIMIT_EXCEEDED" | "PLAN_LIMIT_EXCEEDED" };

const Utf8 = new TextEncoder();
const MAX_QUERY_PLAN_BYTES = 32 * 1024;

function compareStable(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

function evidenceKey(ref: SourceRefV1): string {
  return ref.kind === "span" ? `${ref.sourceId}:${ref.sha256}:${ref.startByte}:${ref.endByte}` : `media:${ref.representationId}:${ref.sha256}`;
}

function canonicalEvidence(refs: readonly SourceRefV1[]): SourceRefV1[] {
  const map = new Map<string, SourceRefV1>();
  for (const ref of refs) map.set(evidenceKey(ref), ref);
  return [...map.values()].sort((left, right) => compareStable(evidenceKey(left), evidenceKey(right)));
}

function canonicalSources(values: readonly ContextSource[]): ContextSource[] | null {
  const sources = [...values].sort((left, right) => compareStable(left.versionId, right.versionId));
  if (new Set(sources.map((source) => source.versionId)).size !== sources.length
    || sources.filter((source) => source.kind === "task").length !== 1) return null;
  return sources;
}

function hasAdmittedScope(assessment: z.infer<typeof AssessmentV1>, admittedObjectiveIds: string[]): boolean {
  const decision = assessment.body.decision;
  const admitted = new Set(admittedObjectiveIds);
  const subset = (allowed: string[]) => admitted.size > 0 && [...admitted].every((id) => allowed.includes(id));
  if (decision.kind === "proceed" || decision.kind === "proceed_with_assumption" || decision.kind === "partial" || decision.kind === "restrict") {
    return subset(decision.allowedIds);
  }
  return decision.kind === "conditional" && decision.branches.some((branch) => subset(branch.allowedIds));
}

function refsAreInScope(refs: readonly SourceRefV1[], objectiveId: string, members: z.infer<typeof ContextScopeV1>['body']['members']): boolean {
  return refs.length > 0 && refs.every((ref) => members.some((member) => member.visibleToObjectiveIds.includes(objectiveId)
    && (ref.kind === "span" ? (member.source.assessmentSourceId ?? member.source.sourceId) === ref.sourceId
      : member.source.representationId === ref.representationId)
    && member.source.representationDigest === ref.sha256));
}

function explicitLiterals(assessment: z.infer<typeof AssessmentV1>, objectiveId: string): { phrases: string[]; refs: SourceRefV1[] } {
  const phrases: string[] = [];
  const refs: SourceRefV1[] = [];
  for (const constraint of assessment.body.constraints) {
    if (constraint.origin !== "explicit_user" || constraint.value.tag !== "literal"
      || (constraint.scopeObjectiveIds.length > 0 && !constraint.scopeObjectiveIds.includes(objectiveId))) continue;
    phrases.push(constraint.value.text);
    refs.push(...constraint.evidence);
  }
  return { phrases: [...new Set(phrases)].sort(compareStable), refs };
}

function sealPlan(bodyValue: unknown):
  | { ok: true; plan: ContextQueryPlanType }
  | { ok: false; reason: "QUERY_LIMIT_EXCEEDED" | "PLAN_LIMIT_EXCEEDED" } {
  const parsed = ContextQueryPlanBodyV1.safeParse(bodyValue);
  if (!parsed.success) return { ok: false, reason: "QUERY_LIMIT_EXCEEDED" };
  const body = parsed.data;
  if (Utf8.encode(canonicalJson(body)).byteLength > MAX_QUERY_PLAN_BYTES) return { ok: false, reason: "PLAN_LIMIT_EXCEEDED" };
  return { ok: true, plan: { schemaVersion: 1, digest: digestJson(body), body } };
}

/** Build round-one lexical and explicit-literal queries from a validated assessment and frozen source scope. */
export function buildInitialContextQueryPlanV1(inputValue: unknown): ContextQueryPlanResultV1 {
  const parsed = BuildInitialQueryPlanRequestV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const input = parsed.data;
  if (digestJson(input.assessment.body) !== input.assessment.digest) return { ok: false, reason: "ASSESSMENT_DIGEST_MISMATCH" };
  if (digestJson(input.scope.body) !== input.scope.digest || input.scope.body.assessmentDigest !== input.assessment.digest
    || input.scope.body.intakeDigest !== input.assessment.body.intakeDigest || input.scope.body.lane !== input.assessment.body.lane) {
    return { ok: false, reason: "SOURCE_SCOPE_INVALID" };
  }
  const admittedObjectiveIds = input.scope.body.admittedObjectiveIds;
  const sources = canonicalSources(input.scope.body.members.map((member) => member.source));
  if (!sources) return { ok: false, reason: "SOURCE_SCOPE_INVALID" };
  if (!hasAdmittedScope(input.assessment, admittedObjectiveIds)) return { ok: false, reason: "OBJECTIVE_NOT_AUTHORIZED" };
  const queries: ContextQueryVariant[] = [];
  for (const objectiveId of admittedObjectiveIds) {
    const objective = input.assessment.body.objectives.find((item) => item.id === objectiveId);
    if (!objective || objective.unresolved) return { ok: false, reason: "OBJECTIVE_NOT_AUTHORIZED" };
    const literalSet = explicitLiterals(input.assessment, objectiveId);
    const evidence = canonicalEvidence([...objective.evidence, ...literalSet.refs]);
    if (!refsAreInScope(evidence, objectiveId, input.scope.body.members)) return { ok: false, reason: "QUERY_PROVENANCE_MISSING" };
    if (literalSet.phrases.length > CONTEXT_RANKING_POLICY_V1.maxExactPhrasesPerQuery || evidence.length > 16) {
      return { ok: false, reason: "QUERY_LIMIT_EXCEEDED" };
    }
    queries.push({ objectiveId, round: 1, text: objective.goalSummary, exactPhrases: literalSet.phrases, inputEvidence: evidence });
  }
  queries.sort((left, right) => compareStable(left.objectiveId, right.objectiveId) || left.round - right.round);
  const result = sealPlan({
    schemaVersion: 1,
    intakeDigest: input.assessment.body.intakeDigest,
    assessmentDigest: input.assessment.digest,
    scopeDigest: input.scope.digest,
    policyRevision: "context-query-v1",
    rankerRevision: CONTEXT_RANKING_POLICY_V1.revision,
    chunkerRevision: "text-chunker-2048-v2",
    sources,
    allowedObjectiveIds: admittedObjectiveIds,
    queries,
  });
  return result.ok ? result : { ok: false, reason: result.reason };
}

/** Add at most one evidence-grounded second-round query for each objective with retrievable mandatory gaps. */
export function addContextGapQueryVariantsV1(inputValue: unknown): ContextGapQueryResultV1 {
  const parsed = GapQueryRequestV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const { assessment, scope, plan, pack } = parsed.data;
  if (digestJson(assessment.body) !== assessment.digest || plan.body.assessmentDigest !== assessment.digest
    || plan.body.intakeDigest !== assessment.body.intakeDigest || digestJson(plan.body) !== plan.digest
    || digestJson(scope.body) !== scope.digest || scope.body.assessmentDigest !== assessment.digest
    || scope.body.intakeDigest !== assessment.body.intakeDigest || scope.digest !== plan.body.scopeDigest
    || scope.body.lane !== assessment.body.lane || !hasAdmittedScope(assessment, plan.body.allowedObjectiveIds)
    || plan.body.allowedObjectiveIds.join("\u0000") !== scope.body.admittedObjectiveIds.join("\u0000")) {
    return { ok: false, reason: "PLAN_BINDING_MISMATCH" };
  }
  const scopeSources = canonicalSources(scope.body.members.map((member) => member.source));
  if (!scopeSources || canonicalJson(scopeSources) !== canonicalJson(plan.body.sources)) return { ok: false, reason: "PLAN_BINDING_MISMATCH" };
  if (digestJson(pack.body) !== pack.digest || pack.body.assessmentDigest !== plan.body.assessmentDigest
    || pack.body.intakeDigest !== plan.body.intakeDigest || pack.body.scopeDigest !== plan.body.scopeDigest
    || pack.body.admittedObjectiveIds.join("\u0000") !== plan.body.allowedObjectiveIds.join("\u0000")
    || canonicalJson(pack.body.sources) !== canonicalJson(plan.body.sources)
    || pack.body.coverageManifest !== undefined && (pack.body.coverageManifest.digest !== pack.body.coverageManifestDigest
      || digestJson({ schemaVersion: pack.body.coverageManifest.schemaVersion, segments: pack.body.coverageManifest.segments }) !== pack.body.coverageManifest.digest)) {
    return { ok: false, reason: "PACK_BINDING_MISMATCH" };
  }
  const expectedRequirements = assessment.body.requirements.filter((requirement) => plan.body.allowedObjectiveIds.includes(requirement.objectiveId));
  if (pack.body.coverage.length !== expectedRequirements.length || pack.body.coverage.some((coverage) => {
    const requirement = expectedRequirements.find((item) => item.id === coverage.requirementId);
    return !requirement || requirement.objectiveId !== coverage.objectiveId || requirement.required !== coverage.mandatory;
  })) {
    return { ok: false, reason: "PACK_BINDING_MISMATCH" };
  }
  const gapStates = new Set(["missing", "stale", "conflict", "unverified"]);
  const gapRequirementIds = new Set(pack.body.coverage.filter((item) => item.mandatory && gapStates.has(item.state)).map((item) => item.requirementId));
  if (gapRequirementIds.size === 0) return { ok: true, plan, addedObjectiveIds: [] };
  const requirementById = new Map(assessment.body.requirements.map((requirement) => [requirement.id, requirement]));
  const gapsByObjective = new Map<string, RequirementV1[]>();
  for (const coverage of pack.body.coverage.filter((item) => gapRequirementIds.has(item.requirementId))) {
    const requirement = requirementById.get(coverage.requirementId);
    if (!requirement || !requirement.required || requirement.objectiveId !== coverage.objectiveId
      || !plan.body.allowedObjectiveIds.includes(requirement.objectiveId)) return { ok: false, reason: "PACK_BINDING_MISMATCH" };
    const group = gapsByObjective.get(requirement.objectiveId) ?? [];
    group.push(requirement);
    gapsByObjective.set(requirement.objectiveId, group);
  }
  const queries = [...plan.body.queries];
  const addedObjectiveIds: string[] = [];
  const sourceScope = scope.body.members;
  for (const [objectiveId, requirements] of [...gapsByObjective].sort(([left], [right]) => compareStable(left, right))) {
    if (queries.some((query) => query.objectiveId === objectiveId && query.round === 2)) continue;
    const objective = assessment.body.objectives.find((item) => item.id === objectiveId);
    if (!objective || objective.unresolved) return { ok: false, reason: "PACK_BINDING_MISMATCH" };
    const literalSet = explicitLiterals(assessment, objectiveId);
    const capabilities = [...new Set(requirements.map((requirement) => requirement.capabilityKey.replaceAll("_", " ")))].sort(compareStable);
    const queryText = [objective.goalSummary, ...capabilities].join(" ");
    const evidence = canonicalEvidence([
      ...objective.evidence,
      ...requirements.flatMap((requirement) => requirement.evidence),
      ...literalSet.refs,
    ]);
    if (!refsAreInScope(evidence, objectiveId, sourceScope)) return { ok: false, reason: "QUERY_PROVENANCE_MISSING" };
    if (Utf8.encode(queryText).byteLength > 512 || literalSet.phrases.length > CONTEXT_RANKING_POLICY_V1.maxExactPhrasesPerQuery || evidence.length > 16) {
      return { ok: false, reason: "QUERY_LIMIT_EXCEEDED" };
    }
    queries.push({ objectiveId, round: 2, text: queryText, exactPhrases: literalSet.phrases, inputEvidence: evidence });
    addedObjectiveIds.push(objectiveId);
  }
  queries.sort((left, right) => compareStable(left.objectiveId, right.objectiveId) || left.round - right.round);
  const result = sealPlan({ ...plan.body, queries });
  return result.ok
    ? { ok: true, plan: result.plan, addedObjectiveIds: addedObjectiveIds.sort(compareStable) }
    : { ok: false, reason: result.reason };
}

/** Strip provenance metadata from a validated plan for the ranker's strict query request. */
export function contextQueriesForRankingV1(planValue: unknown, assessmentValue: unknown, scopeValue: unknown, packValue?: unknown):
  | { ok: true; queries: Array<{ objectiveId: string; round: number; text: string; exactPhrases: string[] }> }
  | { ok: false; reason: "PLAN_INVALID" } {
  const parsed = ContextQueryPlanV1.safeParse(planValue);
  const assessmentResult = AssessmentV1.safeParse(assessmentValue);
  const scopeResult = ContextScopeV1.safeParse(scopeValue);
  if (!parsed.success || !assessmentResult.success || !scopeResult.success || digestJson(parsed.data.body) !== parsed.data.digest
    || digestJson(assessmentResult.data.body) !== assessmentResult.data.digest
    || parsed.data.body.assessmentDigest !== assessmentResult.data.digest
    || parsed.data.body.intakeDigest !== assessmentResult.data.body.intakeDigest
    || digestJson(scopeResult.data.body) !== scopeResult.data.digest
    || scopeResult.data.digest !== parsed.data.body.scopeDigest
    || !hasAdmittedScope(assessmentResult.data, parsed.data.body.allowedObjectiveIds)) return { ok: false, reason: "PLAN_INVALID" };
  const initial = buildInitialContextQueryPlanV1({
    schemaVersion: 1,
    assessment: assessmentResult.data,
    scope: scopeResult.data,
  });
  if (!initial.ok) return { ok: false, reason: "PLAN_INVALID" };
  if (parsed.data.body.queries.some((query) => query.round === 2)) {
    if (packValue === undefined) return { ok: false, reason: "PLAN_INVALID" };
    const extended = addContextGapQueryVariantsV1({ schemaVersion: 1, assessment: assessmentResult.data,
      scope: scopeResult.data, plan: initial.plan, pack: packValue });
    if (!extended.ok || extended.plan.digest !== parsed.data.digest) return { ok: false, reason: "PLAN_INVALID" };
  } else if (initial.plan.digest !== parsed.data.digest) return { ok: false, reason: "PLAN_INVALID" };
  return { ok: true, queries: parsed.data.body.queries.map(({ objectiveId, round, text, exactPhrases }) => ({ objectiveId, round, text, exactPhrases })) };
}
