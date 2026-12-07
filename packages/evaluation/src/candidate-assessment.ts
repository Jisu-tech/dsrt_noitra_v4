import { digestJson } from "@noitra/admission";
import {
  EvaluationCandidateAssessmentInputV1,
  EvaluationCandidateAssessmentResultV1,
  type EvaluationCandidateAssessmentResult,
} from "@noitra/contracts/v1";
import { assessEvaluationGateReceiptsV1 } from "./gate-receipts.js";

/** Bind N4-09 receipt assessment to the exact N4-08 handoff; this remains short of release authorization. */
export function assessEvaluationCandidateV1(inputValue: unknown): EvaluationCandidateAssessmentResult {
  const parsed = EvaluationCandidateAssessmentInputV1.safeParse(inputValue);
  if (!parsed.success) return unavailable("ASSESSMENT_INPUT_INVALID");
  const { candidateHandoff, gateAssessmentInput } = parsed.data;
  if (candidateHandoff.status !== "ready_for_evaluation") return unavailable("CANDIDATE_UNAVAILABLE");
  const { digest: candidateHandoffDigest, ...handoffBody } = candidateHandoff;
  if (digestJson(handoffBody) !== candidateHandoffDigest) return unavailable("CANDIDATE_HANDOFF_INVALID");
  if (gateAssessmentInput.runId !== candidateHandoff.runId
    || gateAssessmentInput.laneId !== candidateHandoff.laneId
    || gateAssessmentInput.candidateManifestDigest !== candidateHandoff.candidateManifestDigest) {
    return unavailable("SUBJECT_MISMATCH");
  }
  const assessment = assessEvaluationGateReceiptsV1(gateAssessmentInput);
  if (!assessment) return unavailable("GATE_ASSESSMENT_INVALID");

  const body = {
    schemaVersion: 1 as const,
    status: "assessed" as const,
    interpretation: "candidate_integrity_and_receipt_binding_only" as const,
    candidateHandoffDigest,
    candidateManifestDigest: candidateHandoff.candidateManifestDigest,
    requestProofDigest: candidateHandoff.requestProofDigest,
    assessment,
  };
  const result = EvaluationCandidateAssessmentResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : unavailable("GATE_ASSESSMENT_INVALID");
}

function unavailable(reason: Extract<EvaluationCandidateAssessmentResult, { status: "unavailable" }> ["reason"]): EvaluationCandidateAssessmentResult {
  return { schemaVersion: 1, status: "unavailable", reason };
}
