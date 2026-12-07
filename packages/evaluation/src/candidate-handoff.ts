import { digestJson } from "@noitra/admission";
import {
  ExecutionAttemptStatusV1,
  ExecutionCandidateArtifactV1,
  ExecutionRequestProofV1,
  EvaluationCandidateHandoffResultV1,
  type EvaluationCandidateHandoffResult,
} from "@noitra/contracts/v1";
import { verifyExecutionCandidateArtifactV1 } from "@noitra/execution";

export type EvaluationCandidateHandoffInputV1 = {
  expectedRunId: string;
  expectedLaneId: string;
  requestProof: unknown;
  attemptStatus: unknown;
  candidateManifest: unknown;
  candidateBytes: Uint8Array;
};

/** Verify the N4-08 candidate handoff before N4-09 checks; never authorizes release or claims quality. */
export function bindEvaluationCandidateV1(input: EvaluationCandidateHandoffInputV1): EvaluationCandidateHandoffResult {
  if (!input || typeof input !== "object" || !isUuid(input.expectedRunId) || !isUuid(input.expectedLaneId)
    || !(input.candidateBytes instanceof Uint8Array)) return unavailable("INPUT_INVALID");
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  const status = ExecutionAttemptStatusV1.safeParse(input.attemptStatus);
  const manifest = ExecutionCandidateArtifactV1.safeParse(input.candidateManifest);
  if (!proof.success || !status.success || !manifest.success) return unavailable("INPUT_INVALID");
  if (proof.data.runId !== input.expectedRunId || manifest.data.body.runId !== input.expectedRunId) return unavailable("RUN_MISMATCH");
  if (proof.data.laneId !== input.expectedLaneId || manifest.data.body.laneId !== input.expectedLaneId) return unavailable("LANE_MISMATCH");
  if (status.data.attemptId !== proof.data.attemptId || manifest.data.body.attemptId !== proof.data.attemptId) return unavailable("ATTEMPT_MISMATCH");
  if (status.data.dispatch !== "finished") return unavailable("ATTEMPT_NOT_FINISHED");
  if (status.data.content !== "candidate_ready") return unavailable("CONTENT_NOT_CANDIDATE");
  const artifact = verifyExecutionCandidateArtifactV1(manifest.data, proof.data, input.candidateBytes);
  if (!artifact) return unavailable("ARTIFACT_INTEGRITY_INVALID");

  const body = {
    schemaVersion: 1 as const,
    status: "ready_for_evaluation" as const,
    interpretation: "candidate_integrity_only" as const,
    runId: input.expectedRunId,
    laneId: input.expectedLaneId,
    attemptId: proof.data.attemptId,
    providerId: proof.data.providerId,
    modelIdentityId: proof.data.modelIdentityId,
    deploymentRevisionId: proof.data.deploymentRevisionId,
    adapterRevision: proof.data.adapterRevision,
    endpointConfigDigest: proof.data.endpointConfigDigest,
    requestedModelId: proof.data.requestedModelId,
    observedModels: artifact.body.observedModels,
    finish: artifact.body.finish,
    candidateManifestDigest: artifact.digest,
    requestProofDigest: proof.data.digest,
    contentSha256: artifact.body.contentSha256,
    byteLength: artifact.body.byteLength,
    declaredMediaType: artifact.body.declaredMediaType,
    schemaValidation: artifact.body.schemaValidation,
    settlement: status.data.settlement,
  };
  const checked = EvaluationCandidateHandoffResultV1.safeParse({ ...body, digest: digestJson(body) });
  return checked.success ? checked.data : unavailable("ARTIFACT_INTEGRITY_INVALID");
}

function unavailable(reason: Extract<EvaluationCandidateHandoffResult, { status: "unavailable" }> ["reason"]): EvaluationCandidateHandoffResult {
  return { schemaVersion: 1, status: "unavailable", reason };
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}
