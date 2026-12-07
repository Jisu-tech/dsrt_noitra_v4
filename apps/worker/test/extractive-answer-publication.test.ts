import assert from "node:assert/strict";
import test from "node:test";
import { assessEvaluationGateReceiptsV1, sealEvaluationGateReceiptV1 } from "@noitra/evaluation";
import { readVerifiedExtractiveAnswerAssessmentV1 } from "../src/extractive-answer-publication.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (value: string) => value.repeat(64);

function passingAssessment() {
  const input = {
    schemaVersion: 1 as const,
    runId: uuid(1),
    laneId: uuid(2),
    stageGeneration: 1,
    candidateManifestDigest: digest("a"),
    subjectManifestDigest: digest("b"),
    intakeDigest: digest("c"),
    rubricDigest: digest("d"),
    scopeDigest: digest("e"),
    evaluationPolicyRevision: "policy.extractive.v1",
    gates: [{
      gateId: "gate.source-linkage",
      gateRevision: "gate.source-linkage.v1",
      obligationIds: ["obligation.source-linkage"],
      targetArtifactDigest: digest("f"),
      verifierRevision: "verifier.source-span.v1",
      independencePolicyRevision: null,
      mandatory: true,
      applicability: "applicable" as const,
      applicabilityEvidenceDigest: null,
    }],
    receipts: [] as NonNullable<ReturnType<typeof sealEvaluationGateReceiptV1>>[],
  };
  const receipt = sealEvaluationGateReceiptV1({
    schemaVersion: 1,
    runId: input.runId,
    laneId: input.laneId,
    stageGeneration: input.stageGeneration,
    gateId: "gate.source-linkage",
    gateRevision: "gate.source-linkage.v1",
    obligationIds: ["obligation.source-linkage"],
    targetArtifactDigest: digest("f"),
    subjectManifestDigest: input.subjectManifestDigest,
    intakeDigest: input.intakeDigest,
    rubricDigest: input.rubricDigest,
    scopeDigest: input.scopeDigest,
    verifierRevision: "verifier.source-span.v1",
    independencePolicyRevision: null,
    evidenceRefs: ["artifact.output.v1"],
    verdict: "pass",
    reasonCodes: [],
  });
  assert.ok(receipt);
  input.receipts = [receipt];
  const result = assessEvaluationGateReceiptsV1(input);
  assert.ok(result);
  return { input, result };
}

test("accepts a replayable all-pass extractive answer assessment", () => {
  const { input, result } = passingAssessment();
  const verified = readVerifiedExtractiveAnswerAssessmentV1({ evaluationInput: input, evaluationResult: result });
  assert.equal(verified?.result.overall, "all_pass");
});

test("rejects an all-pass result whose digest or gate verdict was changed", () => {
  const { input, result } = passingAssessment();
  assert.equal(readVerifiedExtractiveAnswerAssessmentV1({ evaluationInput: input,
    evaluationResult: { ...result, inputDigest: digest("9") } }), null);
  assert.equal(readVerifiedExtractiveAnswerAssessmentV1({ evaluationInput: input,
    evaluationResult: { ...result, gateResults: result.gateResults.map((gate) => ({ ...gate, verdict: "fail" })) } }), null);
});

test("rejects an assessment result replayed against another subject or an insufficient gate", () => {
  const { input, result } = passingAssessment();
  const differentSubject = { ...input, scopeDigest: digest("9") };
  assert.equal(readVerifiedExtractiveAnswerAssessmentV1({ evaluationInput: differentSubject, evaluationResult: result }), null);
  const missingReceipt = { ...input, receipts: [] };
  const incomplete = assessEvaluationGateReceiptsV1(missingReceipt);
  assert.ok(incomplete);
  assert.equal(readVerifiedExtractiveAnswerAssessmentV1({ evaluationInput: missingReceipt, evaluationResult: incomplete }), null);
});
