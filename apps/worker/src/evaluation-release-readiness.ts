import {
  EvaluationCandidateHandoffResultV1,
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  EvaluationReportV1,
} from "@noitra/contracts/v1";
import { EvaluationGateAttestationV1, assessReleaseReadinessV1 } from "@noitra/evaluation";
import { z } from "zod";
import { readCurrentEvaluationVerifierKeyV1, verifyPersistedEvaluationGateAttestationV1,
  type EvaluationVerifierAuthorityQueryV1 } from "./evaluation-verifier-authority.js";

const InputV1 = z.strictObject({
  candidateHandoff: EvaluationCandidateHandoffResultV1,
  candidateBytes: z.instanceof(Uint8Array),
  gateAssessmentInput: EvaluationGateAssessmentInputV1,
  gateAssessment: EvaluationGateAssessmentResultV1,
  report: EvaluationReportV1,
  attestations: z.array(EvaluationGateAttestationV1).max(256),
});

/** Recheck each attestation against current database key/revocation state before calculating readiness. */
export async function assessPersistedReleaseReadinessV1(input: {
  query: EvaluationVerifierAuthorityQueryV1;
  evidence: unknown;
}) {
  const parsed = InputV1.safeParse(input.evidence);
  if (!parsed.success) return { status: "withheld" as const, reason: "INPUT_INVALID" as const };
  const { candidateHandoff, candidateBytes, gateAssessmentInput, gateAssessment, report, attestations } = parsed.data;
  const receipts = new Map(gateAssessmentInput.receipts.map((receipt) => [receipt.digest, receipt]));
  if (attestations.length !== gateAssessmentInput.gates.filter((gate) => gate.applicability === "applicable").length) {
    return { status: "withheld" as const, reason: "GATE_SET_MISMATCH" as const };
  }
  const keys = [];
  let nowUtc: string | null = null;
  for (const attestation of attestations) {
    const receipt = receipts.get(attestation.body.receiptDigest);
    if (!receipt) return { status: "withheld" as const, reason: "ATTESTATION_INVALID" as const };
    const current = await readCurrentEvaluationVerifierKeyV1({ query: input.query,
      verifierRevision: attestation.body.verifierRevision, keyId: attestation.body.keyId });
    if (!current) return { status: "withheld" as const, reason: "ATTESTATION_INVALID" as const };
    const verified = await verifyPersistedEvaluationGateAttestationV1({ query: input.query,
      receiptValue: receipt, attestationValue: attestation });
    if (!verified.ok) return { status: "withheld" as const, reason: "ATTESTATION_INVALID" as const };
    keys.push(current.key);
    if (nowUtc === null || Date.parse(current.checkedAtUtc) > Date.parse(nowUtc)) nowUtc = current.checkedAtUtc;
  }
  if (nowUtc === null) return { status: "withheld" as const, reason: "ATTESTATION_MISSING" as const };
  return assessReleaseReadinessV1({ candidateHandoff, candidateBytes, gateAssessmentInput,
    gateAssessment, report, attestations, keys, nowUtc });
}
