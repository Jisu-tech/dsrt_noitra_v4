import assert from "node:assert/strict";
import test from "node:test";
import { EvaluationLabGradeEnvelopeV1, EvaluationLabGradeV1 } from "../src/v1/evaluation-lab-grade.ts";

const grade = {
  packetId: "6bbabf42-0892-4f5d-8b49-42b9e10f7412",
  rubricDigest: "a".repeat(64),
  issuer: "d0b862db-28ce-45c7-a298-0c2f0828f2d5",
  revision: 1,
  method: "B",
  q: 1,
  score: 1,
  critical: false,
  criteria: [{ id: "criterion.correctness", status: "pass", score: 1,
    evidence: [{ digest: "b".repeat(64), schema: "n4-13.grade-evidence.v1" }] }],
  reason: "The response satisfies the frozen criterion.",
};

test("accepts a bounded reviewer grade with exact evidence references", () => {
  assert.equal(EvaluationLabGradeV1.safeParse(grade).success, true);
});

test("allows unresolved outcomes without converting them to a score", () => {
  assert.equal(EvaluationLabGradeV1.safeParse({ ...grade, q: null, score: null, critical: null,
    criteria: [{ id: "criterion.correctness", status: "unknown", score: null, evidence: [] }] }).success, true);
});

test("keeps class C model judgments non-authoritative", () => {
  assert.equal(EvaluationLabGradeV1.safeParse({ ...grade, method: "C", q: null, score: 0.8,
    critical: null }).success, true);
  assert.equal(EvaluationLabGradeV1.safeParse({ ...grade, method: "C" }).success, false);
});

test("rejects false precision, duplicate criteria, and unknown fields", () => {
  assert.equal(EvaluationLabGradeV1.safeParse({ ...grade, q: null, score: 0.5 }).success, false);
  assert.equal(EvaluationLabGradeV1.safeParse({ ...grade, criteria: [grade.criteria[0], grade.criteria[0]] }).success, false);
  assert.equal(EvaluationLabGradeV1.safeParse({ ...grade, candidateText: "must not be embedded" }).success, false);
});

test("accepts a signed-envelope wire shape without treating it as verified evidence", () => {
  const envelope = {
    schema: "urn:noitra:n4-13:grade:v1",
    tenantId: "a80bbfe3-fdc5-4c5d-a533-968a44de2782",
    purpose: "independent_grade",
    rightsEpoch: "0",
    packetDigest: "c".repeat(64),
    grade,
    signature: { algorithm: "Ed25519", keyId: "reviewer-key-epoch-3",
      value: Buffer.alloc(64, 7).toString("base64url") },
  };
  assert.equal(EvaluationLabGradeEnvelopeV1.safeParse(envelope).success, true);
  assert.equal(EvaluationLabGradeEnvelopeV1.safeParse({ ...envelope,
    signature: { ...envelope.signature, value: envelope.signature.value.slice(0, 85) } }).success, false);
  assert.equal(EvaluationLabGradeEnvelopeV1.safeParse({ ...envelope,
    signature: { ...envelope.signature, algorithm: "HS256" } }).success, false);
});
