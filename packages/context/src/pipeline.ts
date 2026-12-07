import { z } from "zod";
import {
  AssessmentV1,
  ContextScopeV1,
  type ContextPackV1,
  type ContextQueryPlanV1 as ContextQueryPlan,
} from "@noitra/contracts/v1";
import { TextChunkV1 } from "./chunking.js";
import { addContextGapQueryVariantsV1, buildInitialContextQueryPlanV1, contextQueriesForRankingV1 } from "./query.js";
import { CONTEXT_RANKING_POLICY_V1, rankAuthorizedChunksV1, type RankedContextCandidateV1 } from "./ranking.js";
import { assembleContextPackV1 } from "./packing.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const compareStable = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const RequirementStateV1 = z.strictObject({
  requirementId: Id,
  state: z.enum(["missing", "stale", "conflict", "revoked", "unverified"]),
});

/**
 * Orchestrate deterministic retrieval over a bounded, caller-authorized chunk projection.
 * The caller must obtain the scope, current authorization, representations, and chunk evidence
 * through trusted persistence adapters. This function performs no database reads or ACL checks.
 */
export const ContextAssemblyPipelineRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assessment: AssessmentV1,
  scope: ContextScopeV1,
  chunks: z.array(TextChunkV1).max(2_048),
  requirementStates: z.array(RequirementStateV1).max(32),
});

export type ContextAssemblyPipelineResultV1 =
  | {
      ok: true;
      plan: ContextQueryPlan;
      pack: ContextPackV1;
      queryVariantCount: number;
      candidateCount: number;
      gapQueryObjectiveIds: string[];
      overSoftDeadline: boolean;
    }
  | { ok: false; stage: "input" | "initial_query" | "initial_rank" | "initial_pack" | "gap_query" | "final_rank" | "final_pack"; reason: string };

function failed(
  stage: Exclude<ContextAssemblyPipelineResultV1, { ok: true }>["stage"],
  reason: string,
): ContextAssemblyPipelineResultV1 {
  return { ok: false, stage, reason };
}

function packCandidates(candidates: RankedContextCandidateV1[]) {
  return candidates.map(({ objectiveId, chunk, lexicalRank, exactRank }) => ({ objectiveId, chunk, lexicalRank, exactRank }));
}

function statesForUnmatchedRequirements(
  assessment: z.infer<typeof AssessmentV1>,
  admittedObjectiveIds: readonly string[],
  states: z.infer<typeof RequirementStateV1>[],
  candidates: RankedContextCandidateV1[],
): z.infer<typeof RequirementStateV1>[] | null {
  const admitted = new Set(admittedObjectiveIds);
  const requirements = assessment.body.requirements.filter((item) => admitted.has(item.objectiveId));
  const requirementIds = new Set(requirements.map((item) => item.id));
  if (states.length !== requirements.length || new Set(states.map((state) => state.requirementId)).size !== states.length
    || states.some((state) => !requirementIds.has(state.requirementId))) return null;
  const matched = new Set(candidates.flatMap((candidate) => candidate.chunk.requiredForIds.filter((id) =>
    requirements.some((requirement) => requirement.id === id && requirement.objectiveId === candidate.objectiveId))));
  return states.filter((state) => !matched.has(state.requirementId));
}

/** Ensure the sealed task source can witness the policy text-input requirement even
 * when its task wording does not lexically match the assessor's normalized objective. */
function withTaskTextRequirementWitnesses(
  assessment: z.infer<typeof AssessmentV1>,
  scope: z.infer<typeof ContextScopeV1>,
  chunks: z.infer<typeof TextChunkV1>[],
  candidates: RankedContextCandidateV1[],
): RankedContextCandidateV1[] {
  const taskMember = scope.body.members.find((member) => member.admissionClass === "task_input" && member.source.kind === "task");
  if (!taskMember) return candidates;
  const witnesses: RankedContextCandidateV1[] = [];
  for (const requirement of assessment.body.requirements) {
    if (!requirement.required || requirement.origin !== "policy" || requirement.capabilityKey !== "text"
      || requirement.minimum.kind !== "boolean" || requirement.minimum.value !== true || requirement.evidence.length !== 0
      || !scope.body.admittedObjectiveIds.includes(requirement.objectiveId)
      || candidates.some((candidate) => candidate.objectiveId === requirement.objectiveId
        && candidate.chunk.requiredForIds.includes(requirement.id))) continue;
    const chunk = chunks.filter((item) => item.trust === "task_instruction"
      && item.sourceVersionId === taskMember.source.versionId
      && item.representationId === taskMember.source.representationId
      && item.representationDigest === taskMember.source.representationDigest
      && item.visibleToObjectiveIds.includes(requirement.objectiveId)
      && item.requiredForIds.includes(requirement.id))
      .sort((left, right) => left.startByte - right.startByte || compareStable(left.chunkId, right.chunkId))[0];
    if (chunk) witnesses.push({ objectiveId: requirement.objectiveId, chunk, lexicalRank: null, exactRank: null });
  }
  if (witnesses.length === 0) return candidates;
  const witnessKeys = new Set(witnesses.map((candidate) => `${candidate.objectiveId}\u0000${candidate.chunk.chunkId}`));
  const retained = candidates.filter((candidate) => !witnessKeys.has(`${candidate.objectiveId}\u0000${candidate.chunk.chunkId}`))
    .slice(0, Math.max(0, CONTEXT_RANKING_POLICY_V1.maxResultsPerRun - witnesses.length));
  return [...retained, ...witnesses];
}

/** Run the fixed one- or two-pass retrieval schedule and return a sealed extractive context pack. */
export function assembleContextPipelineV1(inputValue: unknown): ContextAssemblyPipelineResultV1 {
  const parsed = ContextAssemblyPipelineRequestV1.safeParse(inputValue);
  if (!parsed.success) return failed("input", "INPUT_INVALID");
  const input = parsed.data;
  if (new Set(input.requirementStates.map((state) => state.requirementId)).size !== input.requirementStates.length) {
    return failed("input", "REQUIREMENT_STATE_INVALID");
  }

  const initialPlan = buildInitialContextQueryPlanV1({ schemaVersion: 1, assessment: input.assessment, scope: input.scope });
  if (!initialPlan.ok) return failed("initial_query", initialPlan.reason);
  const initialQueries = contextQueriesForRankingV1(initialPlan.plan, input.assessment, input.scope);
  if (!initialQueries.ok) return failed("initial_query", "PLAN_INVALID");

  const initialRanking = rankAuthorizedChunksV1({ schemaVersion: 1, queries: initialQueries.queries, chunks: input.chunks });
  if (!initialRanking.ok) return failed("initial_rank", initialRanking.reason);
  const initialCandidates = withTaskTextRequirementWitnesses(input.assessment, input.scope, input.chunks, initialRanking.candidates);
  const initialStates = statesForUnmatchedRequirements(input.assessment, input.scope.body.admittedObjectiveIds,
    input.requirementStates, initialCandidates);
  if (!initialStates) return failed("initial_pack", "REQUIREMENT_STATE_INVALID");
  const initialPack = assembleContextPackV1({
    schemaVersion: 1,
    assessment: input.assessment,
    scope: input.scope,
    candidates: packCandidates(initialCandidates),
    requirementStates: initialStates,
  });
  if (!initialPack.ok) return failed("initial_pack", initialPack.reason);

  const gapPlan = addContextGapQueryVariantsV1({
    schemaVersion: 1,
    assessment: input.assessment,
    scope: input.scope,
    plan: initialPlan.plan,
    pack: initialPack.pack,
  });
  if (!gapPlan.ok) return failed("gap_query", gapPlan.reason);
  if (gapPlan.addedObjectiveIds.length === 0) {
    return {
      ok: true,
      plan: initialPlan.plan,
      pack: initialPack.pack,
      queryVariantCount: initialPlan.plan.body.queries.length,
      candidateCount: initialRanking.candidates.length,
      gapQueryObjectiveIds: [],
      overSoftDeadline: initialRanking.overSoftDeadline,
    };
  }

  const finalQueries = contextQueriesForRankingV1(gapPlan.plan, input.assessment, input.scope, initialPack.pack);
  if (!finalQueries.ok) return failed("final_rank", "PLAN_INVALID");
  const finalRanking = rankAuthorizedChunksV1({ schemaVersion: 1, queries: finalQueries.queries, chunks: input.chunks });
  if (!finalRanking.ok) return failed("final_rank", finalRanking.reason);
  const finalCandidates = withTaskTextRequirementWitnesses(input.assessment, input.scope, input.chunks, finalRanking.candidates);
  const finalStates = statesForUnmatchedRequirements(input.assessment, input.scope.body.admittedObjectiveIds,
    input.requirementStates, finalCandidates);
  if (!finalStates) return failed("final_pack", "REQUIREMENT_STATE_INVALID");
  const finalPack = assembleContextPackV1({
    schemaVersion: 1,
    assessment: input.assessment,
    scope: input.scope,
    candidates: packCandidates(finalCandidates),
    requirementStates: finalStates,
  });
  if (!finalPack.ok) return failed("final_pack", finalPack.reason);

  return {
    ok: true,
    plan: gapPlan.plan,
    pack: finalPack.pack,
    queryVariantCount: gapPlan.plan.body.queries.length,
    candidateCount: finalRanking.candidates.length,
    gapQueryObjectiveIds: gapPlan.addedObjectiveIds,
    overSoftDeadline: initialRanking.overSoftDeadline || finalRanking.overSoftDeadline,
  };
}
