import { digestJson } from "@noitra/admission";
import {
  RepairProgressAssessmentInputV1,
  RepairProgressAssessmentResultV1,
  type RepairProgressAssessmentResult,
} from "@noitra/contracts/v1";

/** Compare exact before/after evaluations and explicit obligation evidence without claiming release authority. */
export function assessRepairProgressV1(inputValue: unknown): RepairProgressAssessmentResult {
  const parsed = RepairProgressAssessmentInputV1.safeParse(inputValue);
  if (!parsed.success) return unavailable("INPUT_INVALID");
  const input = parsed.data;
  const previous = input.previousEvaluation;
  const successor = input.successorEvaluation;
  if (digestJson(previous.body) !== previous.digest || digestJson(successor.body) !== successor.digest) {
    return unavailable("REPORT_INTEGRITY_INVALID");
  }
  if (previous.body.subjectManifestDigest !== successor.body.subjectManifestDigest
    || previous.body.intakeDigest !== successor.body.intakeDigest
    || previous.body.scopeDigest !== successor.body.scopeDigest
    || previous.body.rubricDigest !== successor.body.rubricDigest
    || previous.body.evaluationPolicyRevision !== successor.body.evaluationPolicyRevision) return unavailable("SUBJECT_MISMATCH");

  const required = new Set(input.requiredObligationIds);
  const target = new Set(input.targetObligationIds);
  if ([...target].some((id) => !required.has(id))
    || [...input.previousUnresolvedObligationIds, ...input.successorUnresolvedObligationIds].some((id) => !required.has(id))) {
    return unavailable("OBLIGATION_EVIDENCE_INVALID");
  }
  if (successor.body.recommendation === "eligible" && input.successorUnresolvedObligationIds.length > 0) {
    return unavailable("OBLIGATION_EVIDENCE_INVALID");
  }

  const previousDefectCounts = new Map<string, number>();
  for (const defect of previous.body.defects) {
    const signature = materialDefectKey(defect);
    previousDefectCounts.set(signature, (previousDefectCounts.get(signature) ?? 0) + 1);
  }
  let newMaterialDefectCount = 0;
  for (const defect of successor.body.defects) {
    const signature = materialDefectKey(defect);
    const previousCount = previousDefectCounts.get(signature) ?? 0;
    if (previousCount > 0) previousDefectCounts.set(signature, previousCount - 1);
    else newMaterialDefectCount += 1;
  }
  const targetStillUnresolved = input.successorUnresolvedObligationIds.some((id) => target.has(id));

  let status: "full_eligible" | "progressed" | "no_progress";
  let reason: "SUCCESSOR_FULLY_ELIGIBLE" | "UNRESOLVED_OBLIGATIONS_REDUCED" | "UNCHANGED_CANDIDATE_STILL_FAILS" | "REPEATED_FAILURE_WITHOUT_NEW_PROOF" | "NEW_MATERIAL_FAILURE" | "NO_OBLIGATION_REDUCTION";
  if (successor.body.recommendation === "eligible") {
    status = "full_eligible";
    reason = "SUCCESSOR_FULLY_ELIGIBLE";
  } else if (input.previousCandidateDigest === input.successorCandidateDigest && input.successorUnresolvedObligationIds.length > 0) {
    status = "no_progress";
    reason = "UNCHANGED_CANDIDATE_STILL_FAILS";
  } else if (targetStillUnresolved && input.previousFailureFingerprint === input.successorFailureFingerprint
    && input.newIndependentProofDigests.length === 0) {
    status = "no_progress";
    reason = "REPEATED_FAILURE_WITHOUT_NEW_PROOF";
  } else if (newMaterialDefectCount > 0) {
    status = "no_progress";
    reason = "NEW_MATERIAL_FAILURE";
  } else if (input.successorUnresolvedObligationIds.length < input.previousUnresolvedObligationIds.length) {
    status = "progressed";
    reason = "UNRESOLVED_OBLIGATIONS_REDUCED";
  } else {
    status = "no_progress";
    reason = "NO_OBLIGATION_REDUCTION";
  }

  const body = {
    schemaVersion: 1 as const,
    status,
    interpretation: "progress_projection_only" as const,
    inputDigest: digestJson(input),
    previousEvaluationDigest: previous.digest,
    successorEvaluationDigest: successor.digest,
    obligationEvidenceDigest: input.obligationEvidenceDigest,
    previousUnresolvedCount: input.previousUnresolvedObligationIds.length,
    successorUnresolvedCount: input.successorUnresolvedObligationIds.length,
    newMaterialDefectCount,
    reason,
  };
  const result = RepairProgressAssessmentResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : unavailable("INPUT_INVALID");
}

export function verifyRepairProgressAssessmentV1(inputValue: unknown, resultValue: unknown): boolean {
  const parsed = RepairProgressAssessmentResultV1.safeParse(resultValue);
  if (!parsed.success || parsed.data.status === "unavailable") return false;
  const { digest, ...body } = parsed.data;
  if (digestJson(body) !== digest) return false;
  const replayed = assessRepairProgressV1(inputValue);
  return replayed.status !== "unavailable" && replayed.digest === digest;
}

function materialDefectKey(defect: {
  objectiveId: string; deliverableId?: string | undefined; gateId: string; claimIds: string[]; severity: string;
  kind: string; reasonCode: string; repairClass: string;
}): string {
  return digestJson({
    objectiveId: defect.objectiveId,
    deliverableId: defect.deliverableId ?? null,
    gateId: defect.gateId,
    claimIds: defect.claimIds,
    severity: defect.severity,
    kind: defect.kind,
    reasonCode: defect.reasonCode,
    repairClass: defect.repairClass,
  });
}

function unavailable(reason: Extract<RepairProgressAssessmentResult, { status: "unavailable" }> ["reason"]): RepairProgressAssessmentResult {
  return { schemaVersion: 1, status: "unavailable", reason };
}
