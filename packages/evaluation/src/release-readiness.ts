import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  EvaluationCandidateHandoffResultV1,
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  EvaluationReportV1,
} from "@noitra/contracts/v1";
import { verifyEvaluationGateAttestationV1, type EvaluationGateAttestation, type EvaluationVerifierPublicKey } from "./gate-attestations.js";
import { verifyEvaluationGateAssessmentV1 } from "./gate-receipts.js";
import { verifyEvaluationReportV1 } from "./evaluation-report.js";

/** Evidence consistency only. A trusted publisher must still authenticate current policy, ACL and revocation state. */
export type ReleaseReadinessResultV1 =
  | { status: "ready_for_publisher_review"; interpretation: "evidence_consistency_only"; candidateManifestDigest: string; contentSha256: string; evaluationDigest: string; assessmentDigest: string; digest: string }
  | { status: "withheld"; reason: "INPUT_INVALID" | "CANDIDATE_INVALID" | "CANDIDATE_BYTES_MISMATCH" | "ASSESSMENT_INVALID" | "REPORT_INVALID" | "REPORT_SUBJECT_MISMATCH" | "REPORT_RECEIPTS_MISMATCH" | "REPORT_NOT_FULLY_ELIGIBLE" | "GATE_SET_MISMATCH" | "ATTESTATION_MISSING" | "ATTESTATION_INVALID" };

/**
 * Reconcile exact stored candidate bytes, the structural gate assessment, signed per-gate
 * receipts, and an eligible evaluation report. This is deliberately not a publication grant.
 */
export function assessReleaseReadinessV1(value: unknown): ReleaseReadinessResultV1 {
  const parsed = ReleaseReadinessInputV1.safeParse(value);
  if (!parsed.success) return withheld("INPUT_INVALID");
  const { candidateHandoff, candidateBytes, gateAssessmentInput, gateAssessment, report, attestations, keys, nowUtc } = parsed.data;
  if (candidateHandoff.status !== "ready_for_evaluation") return withheld("CANDIDATE_INVALID");
  const { digest: handoffDigest, ...handoffBody } = candidateHandoff;
  if (digestJson(handoffBody) !== handoffDigest) return withheld("CANDIDATE_INVALID");
  const actualDigest = createHash("sha256").update(candidateBytes).digest("hex");
  if (actualDigest !== candidateHandoff.contentSha256 || candidateBytes.byteLength !== candidateHandoff.byteLength) {
    return withheld("CANDIDATE_BYTES_MISMATCH");
  }
  if (!verifyEvaluationGateAssessmentV1(gateAssessmentInput, gateAssessment)
      || gateAssessmentInput.candidateManifestDigest !== candidateHandoff.candidateManifestDigest
      || gateAssessmentInput.runId !== candidateHandoff.runId || gateAssessmentInput.laneId !== candidateHandoff.laneId
      || gateAssessment.overall !== "all_pass") return withheld("ASSESSMENT_INVALID");
  const sealedReport = verifyEvaluationReportV1(report);
  if (!sealedReport) return withheld("REPORT_INVALID");
  const body = sealedReport.body;
  if (body.intakeDigest !== gateAssessmentInput.intakeDigest
      || body.subjectManifestDigest !== gateAssessmentInput.subjectManifestDigest
      || body.scopeDigest !== gateAssessmentInput.scopeDigest || body.rubricDigest !== gateAssessmentInput.rubricDigest
      || body.evaluationPolicyRevision !== gateAssessmentInput.evaluationPolicyRevision) return withheld("REPORT_SUBJECT_MISMATCH");
  const receiptDigests = gateAssessmentInput.receipts.map((receipt) => receipt.digest).sort();
  if (receiptDigests.length !== body.receiptDigests.length
      || receiptDigests.some((digest, index) => digest !== body.receiptDigests[index])) return withheld("REPORT_RECEIPTS_MISMATCH");
  if (body.recommendation !== "eligible" || body.unresolvedGateIds.length || body.omittedDeliverableIds.length
      || body.eligibleDeliverableIds.length === 0 || body.defects.length) return withheld("REPORT_NOT_FULLY_ELIGIBLE");
  const requiredReceipts = gateAssessmentInput.gates.filter((gate) => gate.applicability === "applicable");
  if (gateAssessment.gateResults.some((result) => result.verdict !== "pass" && result.verdict !== "not_applicable")
      || attestations.length !== requiredReceipts.length || keys.length !== attestations.length) return withheld("GATE_SET_MISMATCH");
  const receiptByDigest = new Map(gateAssessmentInput.receipts.map((receipt) => [receipt.digest, receipt]));
  const keyByIdentity = new Map(keys.map((key) => [`${key.verifierRevision}\n${key.keyId}`, key]));
  const attested = new Set<string>();
  for (const attestation of attestations) {
    const receipt = receiptByDigest.get(attestation.body.receiptDigest);
    if (!receipt) return withheld("ATTESTATION_INVALID");
    const identity = `${attestation.body.verifierRevision}\n${attestation.body.keyId}`;
    const key = keyByIdentity.get(identity);
    if (!key || attested.has(receipt.body.gateId)) return withheld("ATTESTATION_INVALID");
    const verified = verifyEvaluationGateAttestationV1({ receipt, attestation, key, nowUtc });
    if (!verified.ok) return withheld("ATTESTATION_INVALID");
    attested.add(receipt.body.gateId);
  }
  if (requiredReceipts.some((gate) => !attested.has(gate.gateId))) return withheld("ATTESTATION_MISSING");
  const readinessBody = {
    status: "ready_for_publisher_review" as const,
    interpretation: "evidence_consistency_only" as const,
    candidateManifestDigest: candidateHandoff.candidateManifestDigest,
    contentSha256: actualDigest,
    evaluationDigest: sealedReport.digest,
    assessmentDigest: gateAssessment.digest,
  };
  return { ...readinessBody, digest: digestJson(readinessBody) };
}

import { z } from "zod";
const ReleaseReadinessInputV1 = z.strictObject({
  candidateHandoff: EvaluationCandidateHandoffResultV1,
  candidateBytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= 2_097_152),
  gateAssessmentInput: EvaluationGateAssessmentInputV1,
  gateAssessment: EvaluationGateAssessmentResultV1,
  report: EvaluationReportV1,
  attestations: z.array(z.unknown()).max(256),
  keys: z.array(z.unknown()).max(256),
  nowUtc: z.iso.datetime(),
}).transform((input) => ({ ...input,
  attestations: input.attestations as EvaluationGateAttestation[],
  keys: input.keys as EvaluationVerifierPublicKey[],
}));
function withheld(reason: Extract<ReleaseReadinessResultV1, { status: "withheld" }> ["reason"]): ReleaseReadinessResultV1 {
  return { status: "withheld", reason };
}
