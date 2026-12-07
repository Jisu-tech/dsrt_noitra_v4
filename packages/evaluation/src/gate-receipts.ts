import { digestJson } from "@noitra/admission";
import {
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  EvaluationGateReceiptBodyV1,
  EvaluationGateReceiptV1,
  type EvaluationGateAssessmentResult,
  type EvaluationGateReceipt,
} from "@noitra/contracts/v1";

/** Seal a deterministic gate receipt. This does not authenticate who ran the verifier. */
export function sealEvaluationGateReceiptV1(value: unknown): EvaluationGateReceipt | null {
  const body = EvaluationGateReceiptBodyV1.safeParse(value);
  if (!body.success) return null;
  return { schemaVersion: 1, body: body.data, digest: digestJson(body.data) };
}

/** Verify the receipt's canonical digest only; source and verifier authority must be checked separately. */
export function verifyEvaluationGateReceiptV1(value: unknown): EvaluationGateReceipt | null {
  const receipt = EvaluationGateReceiptV1.safeParse(value);
  if (!receipt.success || digestJson(receipt.data.body) !== receipt.data.digest) return null;
  return receipt.data;
}

/**
 * Bind immutable gate receipts to one evaluation subject and derive the conjunction state.
 * This structural result never grants release: callers must authenticate the loaded subject,
 * applicability projections, receipt authority, evidence refs, and current release policy.
 */
export function assessEvaluationGateReceiptsV1(inputValue: unknown): EvaluationGateAssessmentResult | null {
  const parsed = EvaluationGateAssessmentInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const input = parsed.data;
  const receipts = new Map(input.receipts.map((receipt) => [receipt.body.gateId, receipt]));
  const requirements = new Map(input.gates.map((gate) => [gate.gateId, gate]));
  const globalReasons = new Set<string>();

  for (const receipt of input.receipts) {
    if (!requirements.has(receipt.body.gateId)) globalReasons.add("FOREIGN_GATE_RECEIPT");
  }

  const gateResults = input.gates.map((gate) => {
    const receipt = receipts.get(gate.gateId);
    if (gate.applicability === "proven_not_applicable") {
      if (receipt) return gateResult(gate.gateId, gate.mandatory, "insufficient_evidence", null, gate.applicabilityEvidenceDigest, ["RECEIPT_FOR_INAPPLICABLE_GATE"]);
      return gateResult(gate.gateId, gate.mandatory, "not_applicable", null, gate.applicabilityEvidenceDigest, []);
    }
    if (gate.applicability === "unresolved") {
      return gateResult(gate.gateId, gate.mandatory, "insufficient_evidence", receipt?.digest ?? null, null, ["GATE_APPLICABILITY_UNRESOLVED"]);
    }
    if (!receipt) return gateResult(gate.gateId, gate.mandatory, "insufficient_evidence", null, null, ["REQUIRED_RECEIPT_MISSING"]);
    if (!receiptMatchesSubject(receipt, gate, input) || !verifyEvaluationGateReceiptV1(receipt)) {
      return gateResult(gate.gateId, gate.mandatory, "insufficient_evidence", receipt.digest, null, ["RECEIPT_BINDING_INVALID"]);
    }
    return gateResult(gate.gateId, gate.mandatory, receipt.body.verdict, receipt.digest, null, receipt.body.reasonCodes);
  });

  const mandatory = gateResults.filter((gate) => gate.mandatory);
  const overall = mandatory.some((gate) => gate.verdict === "fail") ? "failed"
    : mandatory.some((gate) => gate.verdict === "insufficient_evidence") || globalReasons.size > 0 ? "incomplete" : "all_pass";
  if (overall === "failed") globalReasons.add("MANDATORY_GATE_FAILED");
  if (overall === "incomplete") globalReasons.add("MANDATORY_GATE_INSUFFICIENT");

  const body = {
    schemaVersion: 1 as const,
    inputDigest: digestJson(input),
    evaluationPolicyRevision: input.evaluationPolicyRevision,
    interpretation: "receipt_binding_only" as const,
    overall,
    gateResults,
    reasons: [...globalReasons].sort(),
  };
  const checked = EvaluationGateAssessmentResultV1.omit({ digest: true }).safeParse(body);
  if (!checked.success) return null;
  return { ...checked.data, digest: digestJson(checked.data) };
}

/** Replay a structural gate assessment from the exact input. This is not release authorization. */
export function verifyEvaluationGateAssessmentV1(input: unknown, resultValue: unknown): boolean {
  const result = EvaluationGateAssessmentResultV1.safeParse(resultValue);
  if (!result.success) return false;
  const { digest, ...body } = result.data;
  if (digestJson(body) !== digest) return false;
  const replayed = assessEvaluationGateReceiptsV1(input);
  return replayed !== null && digestJson(replayed) === digestJson(result.data);
}

function receiptMatchesSubject(
  receipt: EvaluationGateReceipt,
  gate: (typeof EvaluationGateAssessmentInputV1) ["_output"]["gates"][number],
  input: (typeof EvaluationGateAssessmentInputV1) ["_output"],
): boolean {
  const body = receipt.body;
  return body.runId === input.runId && body.laneId === input.laneId && body.stageGeneration === input.stageGeneration
    && body.gateId === gate.gateId && body.gateRevision === gate.gateRevision
    && sameIds(body.obligationIds, gate.obligationIds) && body.targetArtifactDigest === gate.targetArtifactDigest
    && body.subjectManifestDigest === input.subjectManifestDigest && body.intakeDigest === input.intakeDigest
    && body.rubricDigest === input.rubricDigest && body.scopeDigest === input.scopeDigest
    && body.verifierRevision === gate.verifierRevision
    && body.independencePolicyRevision === gate.independencePolicyRevision && body.evidenceRefs.length > 0;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function gateResult(
  gateId: string,
  mandatory: boolean,
  verdict: "pass" | "fail" | "insufficient_evidence" | "not_applicable",
  receiptDigest: string | null,
  applicabilityEvidenceDigest: string | null,
  reasonCodes: readonly string[],
) {
  return { gateId, mandatory, verdict, receiptDigest, applicabilityEvidenceDigest, reasonCodes: [...new Set(reasonCodes)].sort() };
}
