import { z } from "zod";
import { digestJson } from "@noitra/admission";
import {
  AssessmentV1,
  ContextScopeBodyV1,
  ContextScopeV1,
  ContextScopeMemberV1,
  type ContextScopeV1 as ContextScope,
  type ContextSourceVersionRefV1 as ContextSource,
  type SourceRefV1,
} from "@noitra/contracts/v1";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const BuildContextScopeRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assessment: AssessmentV1,
  workspaceId: Id,
  principalId: Id,
  runId: Id,
  laneId: Id,
  stageGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  membershipEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  lane: z.enum(["soul", "noitra"]),
  policyRevision: Id,
  admissionReferenceTimeUtc: z.iso.datetime(),
  admittedObjectiveIds: z.array(Id).min(1).max(8).refine((ids) => new Set(ids).size === ids.length),
  members: z.array(ContextScopeMemberV1).min(1).max(64),
  historyCutoffUtc: z.iso.datetime().optional(),
  memoryConsentEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  externalPolicyRevision: Id.optional(),
});

export type ContextScopeBuildResultV1 =
  | { ok: true; scope: ContextScope }
  | { ok: false; reason: "INPUT_INVALID" | "ASSESSMENT_DIGEST_MISMATCH" | "OBJECTIVE_NOT_AUTHORIZED" | "SOURCE_EVIDENCE_OUT_OF_SCOPE" | "SCOPE_INVALID" };

function compareId(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

function allowedForAssessment(assessment: z.infer<typeof AssessmentV1>, objectiveIds: string[]): boolean {
  const admitted = new Set(objectiveIds);
  const subset = (allowed: string[]) => admitted.size > 0 && [...admitted].every((id) => allowed.includes(id));
  const decision = assessment.body.decision;
  if (decision.kind === "proceed" || decision.kind === "proceed_with_assumption" || decision.kind === "partial" || decision.kind === "restrict") {
    return subset(decision.allowedIds);
  }
  return decision.kind === "conditional" && decision.branches.some((branch) => subset(branch.allowedIds));
}

function sourceMatchesRef(source: ContextSource, ref: SourceRefV1): boolean {
  return ref.kind === "span"
    ? (source.assessmentSourceId ?? source.sourceId) === ref.sourceId && source.representationDigest === ref.sha256
    : source.representationId === ref.representationId && source.representationDigest === ref.sha256;
}

function evidenceIsVisible(refs: readonly SourceRefV1[], objectiveId: string, members: z.infer<typeof ContextScopeMemberV1>[]): boolean {
  return refs.every((ref) => members.some((member) =>
    member.visibleToObjectiveIds.includes(objectiveId) && sourceMatchesRef(member.source, ref)));
}

function scopeAllowsSourceForObjective(
  source: ContextSource,
  objectiveId: string,
  assessment: z.infer<typeof AssessmentV1>,
): boolean {
  if (source.kind === "task") return true;
  const restrictions = assessment.body.constraints.filter((constraint) => constraint.origin === "explicit_user"
    && constraint.value.tag === "sources"
    && (constraint.scopeObjectiveIds.length === 0 || constraint.scopeObjectiveIds.includes(objectiveId)));
  return restrictions.every((constraint) => {
    if (constraint.value.tag !== "sources") return true;
    if (constraint.value.allowedSourceIds.length === 0) return source.kind !== "external";
    return constraint.value.allowedSourceIds.includes(source.sourceId);
  });
}

/** Freeze caller-authorized source/grant snapshots. Current membership and grant checks belong to the persistence adapter. */
export function freezeContextScopeV1(inputValue: unknown): ContextScopeBuildResultV1 {
  const parsed = BuildContextScopeRequestV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const input = parsed.data;
  if (digestJson(input.assessment.body) !== input.assessment.digest) return { ok: false, reason: "ASSESSMENT_DIGEST_MISMATCH" };
  if (!allowedForAssessment(input.assessment, input.admittedObjectiveIds)) return { ok: false, reason: "OBJECTIVE_NOT_AUTHORIZED" };
  const admittedObjectiveIds = [...input.admittedObjectiveIds].sort(compareId);
  const admitted = new Set(admittedObjectiveIds);
  const orderedInputMembers = [...input.members].sort((left, right) => left.scopeOrdinal - right.scopeOrdinal);
  if (orderedInputMembers.some((member, index) => member.scopeOrdinal !== index)
    || new Set(orderedInputMembers.map((member) => member.source.versionId)).size !== orderedInputMembers.length
    || orderedInputMembers.some((member) => member.visibleToObjectiveIds.some((id) => !admitted.has(id)))) {
    return { ok: false, reason: "SCOPE_INVALID" };
  }
  const members = orderedInputMembers.flatMap((member) => {
    const visibleToObjectiveIds = member.visibleToObjectiveIds.filter((objectiveId) =>
      scopeAllowsSourceForObjective(member.source, objectiveId, input.assessment));
    if (visibleToObjectiveIds.length === 0) return [];
    return [{ ...member, scopeOrdinal: 0, visibleToObjectiveIds }];
  });
  if (members.length > 64) return { ok: false, reason: "SCOPE_INVALID" };
  for (const [scopeOrdinal, member] of members.entries()) members[scopeOrdinal] = { ...member, scopeOrdinal };
  const task = members.find((member) => member.source.kind === "task");
  if (!task || admittedObjectiveIds.some((id) => !task.visibleToObjectiveIds.includes(id))) return { ok: false, reason: "SCOPE_INVALID" };
  for (const objective of input.assessment.body.objectives.filter((item) => admitted.has(item.id))) {
    if (!evidenceIsVisible(objective.evidence, objective.id, members)) return { ok: false, reason: "SOURCE_EVIDENCE_OUT_OF_SCOPE" };
    const constraints = input.assessment.body.constraints.filter((item) => item.scopeObjectiveIds.length === 0 || item.scopeObjectiveIds.includes(objective.id));
    if (constraints.some((item) => !evidenceIsVisible(item.evidence, objective.id, members))) return { ok: false, reason: "SOURCE_EVIDENCE_OUT_OF_SCOPE" };
    const requirements = input.assessment.body.requirements.filter((item) => item.objectiveId === objective.id);
    if (requirements.some((item) => !evidenceIsVisible(item.evidence, objective.id, members))) return { ok: false, reason: "SOURCE_EVIDENCE_OUT_OF_SCOPE" };
  }
  for (const relationship of input.assessment.body.objectiveRelationships ?? []) {
    const relatedObjectiveIds = relationship.kind === "independent_set"
      ? relationship.objectiveIds
      : [relationship.objectiveId, relationship.prerequisiteObjectiveId];
    for (const objectiveId of relatedObjectiveIds.filter((id) => admitted.has(id))) {
      if (!evidenceIsVisible(relationship.evidence, objectiveId, members)) {
        return { ok: false, reason: "SOURCE_EVIDENCE_OUT_OF_SCOPE" };
      }
    }
  }
  const bodyValue = {
    schemaVersion: 1 as const,
    workspaceId: input.workspaceId,
    principalId: input.principalId,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    membershipEpoch: input.membershipEpoch,
    mode: input.mode,
    lane: input.lane,
    intakeDigest: input.assessment.body.intakeDigest,
    assessmentDigest: input.assessment.digest,
    policyRevision: input.policyRevision,
    admissionReferenceTimeUtc: input.admissionReferenceTimeUtc,
    admittedObjectiveIds,
    members,
    ...(input.historyCutoffUtc ? { historyCutoffUtc: input.historyCutoffUtc } : {}),
    ...(input.memoryConsentEpoch ? { memoryConsentEpoch: input.memoryConsentEpoch } : {}),
    ...(input.externalPolicyRevision ? { externalPolicyRevision: input.externalPolicyRevision } : {}),
  };
  const checked = ContextScopeBodyV1.safeParse(bodyValue);
  if (!checked.success) return { ok: false, reason: "SCOPE_INVALID" };
  return { ok: true, scope: { schemaVersion: 1, digest: digestJson(checked.data), body: checked.data } };
}

export function validateContextScopeV1(value: unknown):
  | { ok: true; scope: ContextScope }
  | { ok: false; reason: "SCOPE_INVALID" | "SCOPE_DIGEST_MISMATCH" } {
  const parsed = ContextScopeV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "SCOPE_INVALID" };
  if (digestJson(parsed.data.body) !== parsed.data.digest) return { ok: false, reason: "SCOPE_DIGEST_MISMATCH" };
  return { ok: true, scope: parsed.data };
}
