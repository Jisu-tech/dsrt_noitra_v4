import { createHash } from "node:crypto";
import { z } from "zod";
import { digestJson } from "@noitra/admission";
import {
  ContextJobPreparationV1,
  type ContextPackV1,
  type ContextQueryPlanV1,
  type ContextScopeV1,
} from "@noitra/contracts/v1";
import { chunkTextRepresentationV1, TEXT_CHUNKER_POLICY_V2, type TextChunkV1 } from "./chunking.js";
import { assembleContextPipelineV1 } from "./pipeline.js";
import { freezeContextScopeV1 } from "./scope.js";

const MaterializedAttachmentTextV1 = z.strictObject({
  position: z.number().int().min(0).max(3),
  sourceVersionId: z.uuid(),
  representationId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.number().int().min(1).max(256 * 1024),
  text: z.string().min(1),
}).superRefine((item, ctx) => {
  const bytes = new TextEncoder().encode(item.text);
  if (bytes.byteLength !== item.byteLength || createHash("sha256").update(bytes).digest("hex") !== item.sha256) {
    ctx.addIssue({ code: "custom", path: ["text"], message: "Materialized attachment text does not match its authorized byte claim." });
  }
});

const PURPOSES = ["citation", "execution", "planning", "retrieval", "verification"] as const;

export type TaskContextWorkResultV1 =
  | {
      ok: true;
      scope: ContextScopeV1;
      chunks: TextChunkV1[];
      plan: ContextQueryPlanV1;
      pack: ContextPackV1;
      gapQueryObjectiveIds: string[];
      overSoftDeadline: boolean;
    }
  | {
      ok: false;
      stage: "preparation" | "decision" | "scope" | "chunking" | "retrieval";
      reason: string;
    };

function admittedObjectives(assessment: z.infer<typeof ContextJobPreparationV1>["assessment"]): string[] | null {
  const decision = assessment.body.decision;
  if (decision.kind !== "proceed" && decision.kind !== "proceed_with_assumption"
    && decision.kind !== "partial" && decision.kind !== "restrict") return null;
  return [...decision.allowedIds].sort();
}

/**
 * Build a deterministic task-only context scope and extractive pack from a validated preparation receipt.
 * The caller must first validate the receipt against the lease and must persist the resulting scope/index/pack
 * through fenced database commands; this pure function does not authorize current access or write records.
 */
export function prepareTaskContextWorkV1(preparationValue: unknown, materializedAttachmentsValue: unknown = []): TaskContextWorkResultV1 {
  const parsed = ContextJobPreparationV1.safeParse(preparationValue);
  if (!parsed.success) return { ok: false, stage: "preparation", reason: "PREPARATION_INVALID" };
  const preparation = parsed.data;
  const materializedResult = z.array(MaterializedAttachmentTextV1).max(4).safeParse(materializedAttachmentsValue);
  if (!materializedResult.success || materializedResult.data.length !== preparation.attachmentSources.length
    || materializedResult.data.some((item, index) => {
      const claim = preparation.attachmentSources[index];
      return !claim || item.position !== claim.position || item.sourceVersionId !== claim.source.versionId
        || item.representationId !== claim.source.representationId || item.sha256 !== claim.expectedSha256
        || item.byteLength !== claim.expectedByteLength;
    })) {
    return { ok: false, stage: "preparation", reason: "ATTACHMENT_TEXT_NOT_MATERIALIZED" };
  }
  if (digestJson(preparation.assessment.body) !== preparation.assessment.digest
    || preparation.assessment.body.intakeDigest !== preparation.inputDigest) {
    return { ok: false, stage: "preparation", reason: "ASSESSMENT_BINDING_INVALID" };
  }

  const objectiveIds = admittedObjectives(preparation.assessment);
  if (!objectiveIds?.length) return { ok: false, stage: "decision", reason: "ASSESSMENT_DECISION_NOT_DISPATCHABLE" };
  const stageGeneration = Number(preparation.stageGeneration);
  if (!Number.isSafeInteger(stageGeneration) || stageGeneration < 1) {
    return { ok: false, stage: "preparation", reason: "STAGE_GENERATION_UNSUPPORTED" };
  }

  const scopeResult = freezeContextScopeV1({
    schemaVersion: 1,
    assessment: preparation.assessment,
    workspaceId: preparation.workspaceId,
    principalId: preparation.principalId,
    runId: preparation.runId,
    laneId: preparation.laneId,
    stageGeneration,
    membershipEpoch: preparation.membershipEpoch,
    mode: preparation.mode,
    lane: preparation.lane,
    policyRevision: preparation.policyRevision,
    admissionReferenceTimeUtc: preparation.admissionReferenceTimeUtc,
    admittedObjectiveIds: objectiveIds,
    members: [{
      scopeOrdinal: 0,
      source: preparation.source,
      grantId: preparation.grantId,
      grantEpoch: preparation.grantEpoch,
      admissionClass: "task_input",
      visibleToObjectiveIds: objectiveIds,
      purposes: [...PURPOSES],
    }, ...preparation.attachmentSources.map((claim) => ({
      scopeOrdinal: claim.position + 1,
      source: claim.source,
      grantId: claim.grantId,
      grantEpoch: claim.grantEpoch,
      admissionClass: "attachment" as const,
      visibleToObjectiveIds: objectiveIds,
      purposes: [...PURPOSES],
    }))],
  });
  if (!scopeResult.ok) return { ok: false, stage: "scope", reason: scopeResult.reason };

  const admitted = new Set(objectiveIds);
  // Assessment spans in the task prompt evidence the user's intent; they do not
  // prove the facts requested by that intent. Only the sealed text-input
  // capability is witnessed directly by task instructions below. Evidence
  // requirements must be matched to authorized source-data chunks.
  const taskTextRequirementIds = preparation.assessment.body.requirements
    .filter((requirement) => admitted.has(requirement.objectiveId) && requirement.required
      && requirement.origin === "policy" && requirement.capabilityKey === "text"
      && requirement.minimum.kind === "boolean" && requirement.minimum.value === true
      && requirement.evidence.length === 0)
    .map((requirement) => requirement.id).sort();

  const chunking = chunkTextRepresentationV1({
    schemaVersion: 1,
    source: preparation.source,
    text: preparation.inputBody.originalText,
    regions: [],
    chunkerRevision: TEXT_CHUNKER_POLICY_V2.revision,
    visibleToObjectiveIds: objectiveIds,
    // The sealed task text itself satisfies the policy's text-input capability.
    // It does not satisfy source/citation requirements, which remain evidence-bound.
    requiredForIds: taskTextRequirementIds,
    evidenceBindings: [],
    trust: "task_instruction",
  });
  if (!chunking.ok) return { ok: false, stage: "chunking", reason: chunking.reason };

  const attachmentChunks: TextChunkV1[] = [];
  for (const claim of preparation.attachmentSources) {
    const materialized = materializedResult.data[claim.position];
    const member = scopeResult.scope.body.members.find((item) => item.source.versionId === claim.source.versionId);
    if (!materialized || !member) continue;
    const evidenceBindings = preparation.assessment.body.requirements
      .filter((requirement) => admitted.has(requirement.objectiveId))
      .flatMap((requirement) => requirement.evidence.flatMap((ref) => {
        if (ref.kind !== "span" || ref.sourceId !== claim.source.sourceId || ref.sha256 !== claim.source.representationDigest) return [];
        return [{ objectiveId: requirement.objectiveId, requirementId: requirement.id,
          startByte: ref.startByte, endByte: ref.endByte }];
      }));
    const attachmentChunking = chunkTextRepresentationV1({
      schemaVersion: 1,
      source: claim.source,
      text: materialized.text,
      regions: [],
      chunkerRevision: TEXT_CHUNKER_POLICY_V2.revision,
      visibleToObjectiveIds: member.visibleToObjectiveIds,
      requiredForIds: [],
      evidenceBindings,
      trust: "source_data",
    });
    if (!attachmentChunking.ok) return { ok: false, stage: "chunking", reason: attachmentChunking.reason };
    attachmentChunks.push(...attachmentChunking.chunks);
  }
  const allChunks = [...chunking.chunks, ...attachmentChunks];

  const requirementStates = preparation.assessment.body.requirements
    .filter((requirement) => admitted.has(requirement.objectiveId))
    .map((requirement) => ({ requirementId: requirement.id, state: "missing" as const }))
    .sort((left, right) => left.requirementId < right.requirementId ? -1 : left.requirementId > right.requirementId ? 1 : 0);
  const assembled = assembleContextPipelineV1({
    schemaVersion: 1,
    assessment: preparation.assessment,
    scope: scopeResult.scope,
    chunks: allChunks,
    requirementStates,
  });
  if (!assembled.ok) return { ok: false, stage: "retrieval", reason: `${assembled.stage}:${assembled.reason}` };

  return {
    ok: true,
    scope: scopeResult.scope,
    chunks: allChunks,
    plan: assembled.plan,
    pack: assembled.pack,
    gapQueryObjectiveIds: assembled.gapQueryObjectiveIds,
    overSoftDeadline: assembled.overSoftDeadline,
  };
}
