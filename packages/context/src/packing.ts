import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  AssessmentV1,
  ContextPackBodyV1,
  ContextScopeV1,
  type ContextPackBodyV1 as ContextPackBody,
  type ContextPackV1 as ContextPack,
  type ContextSourceVersionRefV1 as ContextSource,
  type RequirementV1,
} from "@noitra/contracts/v1";
import { contextChunkStorageIdV1, TextChunkV1, type TextChunkV1 as TextChunk } from "./chunking.js";
import { validateContextScopeV1 } from "./scope.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Rank = z.number().int().min(1).max(2_048);
const CandidateV1 = z.strictObject({
  objectiveId: Id,
  chunk: TextChunkV1,
  lexicalRank: Rank.nullable(),
  exactRank: Rank.nullable(),
});
const RequirementStateV1 = z.strictObject({
  requirementId: Id,
  state: z.enum(["missing", "stale", "conflict", "revoked", "unverified"]),
});
const Utf8 = new TextEncoder();

export const CONTEXT_PACKING_POLICY_V1 = Object.freeze({
  revision: "context-pack-2048-v1",
  rankerRevision: "evidence-rank-600k-400k-v1",
  maxCandidatesPerObjective: 40,
  maxCandidatesPerRun: 160,
  maxFragments: 24,
  maxTextBytes: 48 * 1024,
  maxMetadataBytes: 32 * 1024,
});

export const ContextPackRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assessment: AssessmentV1,
  scope: ContextScopeV1,
  candidates: z.array(CandidateV1).max(CONTEXT_PACKING_POLICY_V1.maxCandidatesPerRun),
  requirementStates: z.array(RequirementStateV1).max(32),
});

export type ContextPackAssemblyResultV1 =
  | { ok: true; pack: ContextPack }
  | { ok: false; reason: "INPUT_INVALID" | "CANDIDATE_LIMIT_EXCEEDED" | "SOURCE_BINDING_INVALID" | "REQUIREMENT_STATE_INVALID" | "PACK_LIMIT_EXCEEDED" };

type RankedCandidate = z.infer<typeof CandidateV1> & { score: number };

function sha256(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }
function compareStableId(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

function candidateScore(candidate: z.infer<typeof CandidateV1>): number {
  return (candidate.lexicalRank === null ? 0 : Math.floor(600_000 / (60 + candidate.lexicalRank)))
    + (candidate.exactRank === null ? 0 : Math.floor(400_000 / (60 + candidate.exactRank)));
}

function isAdmittedScopeAllowed(assessment: z.infer<typeof AssessmentV1>, admittedIds: string[]): boolean {
  const decision = assessment.body.decision;
  const admitted = new Set(admittedIds);
  const subsetOf = (allowedIds: string[]) => admitted.size > 0 && [...admitted].every((id) => allowedIds.includes(id));
  if (decision.kind === "proceed" || decision.kind === "proceed_with_assumption" || decision.kind === "partial" || decision.kind === "restrict") {
    return subsetOf(decision.allowedIds);
  }
  if (decision.kind === "conditional") return decision.branches.some((branch) => subsetOf(branch.allowedIds));
  return false;
}

function canonicalSources(sourceValues: unknown[]): ContextSource[] | null {
  const result: ContextSource[] = [];
  for (const value of sourceValues) {
    const parsed = ContextPackBodyV1.shape.sources.element.safeParse(value);
    if (!parsed.success) return null;
    result.push(parsed.data);
  }
  result.sort((left, right) => compareStableId(left.versionId, right.versionId));
  if (new Set(result.map((source) => source.versionId)).size !== result.length) return null;
  if (result.filter((source) => source.kind === "task").length !== 1) return null;
  return result;
}

function matchesSource(chunk: TextChunk, sources: readonly ContextSource[]): boolean {
  const source = sources.find((item) => item.versionId === chunk.sourceVersionId);
  return source !== undefined
    && source.sourceId === chunk.sourceId
    && source.representationId === chunk.representationId
    && source.representationDigest === chunk.representationDigest
    && source.accessEpoch === chunk.accessEpoch
    && source.authority === chunk.authority
    && contextChunkStorageIdV1(chunk.chunkId) === chunk.storageId
    && (chunk.trust !== "task_instruction" || source.kind === "task")
    && digestJson({ chunkerRevision: chunk.chunkerRevision, endByte: chunk.endByte,
      representationDigest: chunk.representationDigest, representationId: chunk.representationId,
      sourceVersionId: chunk.sourceVersionId, startByte: chunk.startByte }) === chunk.chunkId
    && sha256(chunk.text) === chunk.payloadDigest
    && Utf8.encode(chunk.text).byteLength === chunk.byteLength
    && chunk.text.normalize("NFKC").toLowerCase() === chunk.searchProjection;
}

function isVisibleForRetrieval(chunk: TextChunk, objectiveId: string, scope: z.infer<typeof ContextScopeV1>['body']): boolean {
  const member = scope.members.find((item) => item.source.versionId === chunk.sourceVersionId);
  if (!member || !member.purposes.includes("retrieval") || !member.visibleToObjectiveIds.includes(objectiveId)) return false;
  if (member.source.kind === "turn" && chunk.trust !== "historical_data") return false;
  if (member.source.kind === "memory" && chunk.trust !== "preference") return false;
  if ((member.source.kind === "attachment" || member.source.kind === "external") && chunk.trust !== "source_data") return false;
  return true;
}

function fragmentFromCandidate(candidate: RankedCandidate, continuedObjectiveIds: Set<string>, requirementIdsInPack: Set<string>) {
  const chunk = candidate.chunk;
  return {
    fragmentId: chunk.chunkId,
    sourceVersionId: chunk.sourceVersionId,
    representationId: chunk.representationId,
    locator: { kind: "text" as const, span: { startByte: chunk.startByte, endByte: chunk.endByte },
      locationRef: chunk.storageId, sourceLocationRef: chunk.locationRef },
    payloadDigest: chunk.payloadDigest,
    byteLength: chunk.byteLength,
    trust: chunk.trust,
    visibleToObjectiveIds: chunk.visibleToObjectiveIds.filter((id) => continuedObjectiveIds.has(id)).sort(),
    requiredForIds: chunk.requiredForIds.filter((id) => requirementIdsInPack.has(id)).sort(),
  };
}

/**
 * Assemble a deterministic extractive pack from an authorized source projection and bounded retrieval results.
 * This pure function does not perform or replace tenant, ACL, freshness, or access-epoch checks at read time.
 */
export function assembleContextPackV1(inputValue: unknown): ContextPackAssemblyResultV1 {
  const parsed = ContextPackRequestV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const input = parsed.data;
  const assessment = input.assessment;
  const scopeResult = validateContextScopeV1(input.scope);
  if (!scopeResult.ok || digestJson(assessment.body) !== assessment.digest
    || input.scope.body.assessmentDigest !== assessment.digest || input.scope.body.intakeDigest !== assessment.body.intakeDigest
    || input.scope.body.lane !== assessment.body.lane) return { ok: false, reason: "INPUT_INVALID" };
  const admittedObjectiveIds = input.scope.body.admittedObjectiveIds;
  if (!isAdmittedScopeAllowed(assessment, admittedObjectiveIds)) return { ok: false, reason: "INPUT_INVALID" };
  const sourceList = canonicalSources(input.scope.body.members.map((member) => member.source));
  if (!sourceList) return { ok: false, reason: "SOURCE_BINDING_INVALID" };
  const admitted = new Set(admittedObjectiveIds);
  const requirements: RequirementV1[] = assessment.body.requirements
    .filter((requirement) => admitted.has(requirement.objectiveId))
    .sort((a, b) => compareStableId(a.id, b.id));
  const requirementIds = new Set(requirements.map((requirement) => requirement.id));
  if (new Set(input.requirementStates.map((state) => state.requirementId)).size !== input.requirementStates.length
    || input.requirementStates.some((state) => !requirementIds.has(state.requirementId))) {
    return { ok: false, reason: "REQUIREMENT_STATE_INVALID" };
  }
  const objectiveCounts = new Map<string, number>();
  const candidateKeys = new Set<string>();
  const candidates: RankedCandidate[] = [];
  for (const candidate of input.candidates) {
    if (!admitted.has(candidate.objectiveId)) return { ok: false, reason: "INPUT_INVALID" };
    const count = (objectiveCounts.get(candidate.objectiveId) ?? 0) + 1;
    if (count > CONTEXT_PACKING_POLICY_V1.maxCandidatesPerObjective) return { ok: false, reason: "CANDIDATE_LIMIT_EXCEEDED" };
    objectiveCounts.set(candidate.objectiveId, count);
    const key = `${candidate.objectiveId}:${candidate.chunk.chunkId}`;
    if (candidateKeys.has(key)) return { ok: false, reason: "INPUT_INVALID" };
    candidateKeys.add(key);
    if (!candidate.chunk.visibleToObjectiveIds.includes(candidate.objectiveId)
      || !isVisibleForRetrieval(candidate.chunk, candidate.objectiveId, input.scope.body)
      || !matchesSource(candidate.chunk, sourceList)) {
      return { ok: false, reason: "SOURCE_BINDING_INVALID" };
    }
    candidates.push({ ...candidate, score: candidateScore(candidate) });
  }
  const byRank = (left: RankedCandidate, right: RankedCandidate) => right.score - left.score
    || compareStableId(left.chunk.sourceVersionId, right.chunk.sourceVersionId)
    || left.chunk.startByte - right.chunk.startByte
    || compareStableId(left.chunk.chunkId, right.chunk.chunkId)
    || compareStableId(left.objectiveId, right.objectiveId);
  candidates.sort(byRank);

  const states = new Map(input.requirementStates.map((state) => [state.requirementId, state.state]));
  const matchedRequirements = new Set(candidates.flatMap((candidate) => candidate.chunk.requiredForIds
    .filter((id) => requirementIds.has(id) && requirements.some((requirement) => requirement.id === id && requirement.objectiveId === candidate.objectiveId))));
  if (input.requirementStates.length !== requirements.filter((item) => !matchedRequirements.has(item.id)).length
    || requirements.some((item) => !matchedRequirements.has(item.id) && !states.has(item.id))
    || input.requirementStates.some((state) => matchedRequirements.has(state.requirementId))) {
    return { ok: false, reason: "REQUIREMENT_STATE_INVALID" };
  }
  const selected = new Map<string, RankedCandidate>();
  const selectedRequirements = new Map<string, string[]>();
  let textBytes = 0;
  const reserve = (candidate: RankedCandidate, requirementId?: string): boolean => {
    const chunkId = candidate.chunk.chunkId;
    if (!selected.has(chunkId)) {
      if (selected.size >= CONTEXT_PACKING_POLICY_V1.maxFragments
        || textBytes + candidate.chunk.byteLength > CONTEXT_PACKING_POLICY_V1.maxTextBytes) return false;
      selected.set(chunkId, candidate);
      textBytes += candidate.chunk.byteLength;
    }
    if (requirementId) {
      const covered = selectedRequirements.get(requirementId) ?? [];
      if (!covered.includes(chunkId)) covered.push(chunkId);
      selectedRequirements.set(requirementId, covered);
    }
    return true;
  };

  // Reserve one ranked witness for each mandatory requirement before considering optional context.
  const mandatoryByObjective = new Map<string, RequirementV1[]>();
  for (const requirement of requirements.filter((item) => item.required)) {
    const list = mandatoryByObjective.get(requirement.objectiveId) ?? [];
    list.push(requirement);
    mandatoryByObjective.set(requirement.objectiveId, list);
  }
  const mandatoryObjectives = [...mandatoryByObjective.keys()].sort(compareStableId);
  const maxRequirementsPerObjective = Math.max(0, ...[...mandatoryByObjective.values()].map((items) => items.length));
  for (let index = 0; index < maxRequirementsPerObjective; index += 1) {
    for (const objectiveId of mandatoryObjectives) {
      const requirement = mandatoryByObjective.get(objectiveId)![index];
      if (!requirement) continue;
      const eligible = candidates.filter((candidate) => candidate.objectiveId === requirement.objectiveId
        && candidate.chunk.requiredForIds.includes(requirement.id));
      if (!eligible.length) continue;
      const witness = eligible.find((candidate) => selected.has(candidate.chunk.chunkId)
        || (selected.size < CONTEXT_PACKING_POLICY_V1.maxFragments
          && textBytes + candidate.chunk.byteLength <= CONTEXT_PACKING_POLICY_V1.maxTextBytes));
      if (!witness) continue;
      reserve(witness, requirement.id);
    }
  }

  // Fill remaining capacity with ranked, extractive context; retrieval scores are rank signals, not confidence.
  for (const candidate of candidates) reserve(candidate);

  for (const requirement of requirements) {
    const selectedWitnesses = candidates
      .filter((candidate) => candidate.objectiveId === requirement.objectiveId
        && selected.has(candidate.chunk.chunkId) && candidate.chunk.requiredForIds.includes(requirement.id))
      .map((candidate) => candidate.chunk.chunkId).sort(compareStableId);
    if (selectedWitnesses.length) selectedRequirements.set(requirement.id, selectedWitnesses);
  }

  const coverage = requirements.map((requirement) => {
    const witnessIds = (selectedRequirements.get(requirement.id) ?? []).sort(compareStableId);
    const fallbackState = states.get(requirement.id)!;
    let state: "present" | "missing" | "stale" | "conflict" | "revoked" | "unverified" | "overflow";
    if (witnessIds.length) state = "present";
    else if (candidates.some((candidate) => candidate.objectiveId === requirement.objectiveId
      && candidate.chunk.requiredForIds.includes(requirement.id))) state = "overflow";
    else state = fallbackState;
    return {
      requirementId: requirement.id,
      objectiveId: requirement.objectiveId,
      mandatory: requirement.required,
      state,
      fragmentIds: witnessIds,
      reasonCodes: state === "present" ? [] : [state === "overflow" ? "context_budget_exhausted" : `evidence_${state}`],
    };
  });
  const blockedObjectives = new Set(coverage.filter((item) => item.mandatory && item.state !== "present").map((item) => item.objectiveId));
  const continuedObjectiveIds = [...admitted].filter((id) => !blockedObjectives.has(id)).sort();
  const disposition = continuedObjectiveIds.length === 0 ? "blocked"
    : continuedObjectiveIds.length < admitted.size ? "partial" : "ready";
  const continued = new Set(continuedObjectiveIds);
  const fragments = [...selected.values()].map((candidate) => fragmentFromCandidate(candidate, continued, requirementIds))
    .sort((a, b) => compareStableId(a.fragmentId, b.fragmentId));
  const body: ContextPackBody = {
    schemaVersion: 1,
    intakeDigest: assessment.body.intakeDigest,
    assessmentDigest: assessment.digest,
    scopeDigest: input.scope.digest,
    policyRevision: CONTEXT_PACKING_POLICY_V1.revision,
    rankerRevision: CONTEXT_PACKING_POLICY_V1.rankerRevision,
    chunkerRevision: "text-chunker-2048-v2",
    lane: input.scope.body.lane,
    sources: sourceList,
    fragments,
    coverage,
    admittedObjectiveIds: [...admitted].sort(compareStableId),
    continuedObjectiveIds,
    disposition,
  };
  const checked = ContextPackBodyV1.safeParse(body);
  if (!checked.success || Utf8.encode(canonicalJson(body)).byteLength > CONTEXT_PACKING_POLICY_V1.maxMetadataBytes) {
    return { ok: false, reason: "PACK_LIMIT_EXCEEDED" };
  }
  return { ok: true, pack: { schemaVersion: 1, digest: digestJson(checked.data), body: checked.data } };
}
