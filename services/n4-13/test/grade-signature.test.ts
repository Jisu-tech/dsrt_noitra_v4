import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import { EvaluationLabGradeEnvelopeV1 } from "@noitra/contracts/v1";
import { authorizeEvaluationLabGradeV1, evaluationLabGradeSignatureMessageV1,
  verifyEvaluationLabGradeEnvelopeSignatureV1 } from "../src/grade-signature.js";

const issuer = "d0b862db-28ce-45c7-a298-0c2f0828f2d5";
const tenantId = "a80bbfe3-fdc5-4c5d-a533-968a44de2782";
const nowUtc = "2026-12-04T12:00:00.000Z";
const grade = {
  packetId: "6bbabf42-0892-4f5d-8b49-42b9e10f7412", rubricDigest: "a".repeat(64), issuer,
  revision: 1, method: "B" as const, q: 1 as const, score: 1, critical: false,
  criteria: [{ id: "criterion.correctness", status: "pass" as const, score: 1, evidence: [] }],
  reason: "The response satisfies the frozen criterion.",
};

describe("N4-13 GradeV1 envelope signature", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyId = "reviewer-key-epoch-3";
  const key = {
    keyId, issuer, algorithm: "Ed25519" as const,
    publicKeySpkiBase64Url: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    validFromUtc: "2026-12-01T00:00:00.000Z", validUntilUtc: "2027-01-01T00:00:00.000Z", revokedAtUtc: null,
  };
  const unsigned = {
    schema: "urn:noitra:n4-13:grade:v1" as const, tenantId, purpose: "independent_grade" as const,
    rightsEpoch: "4", packetDigest: "c".repeat(64), grade,
  };
  const signEnvelope = (gradeValue = grade) => {
    const message = evaluationLabGradeSignatureMessageV1({ ...unsigned, grade: gradeValue,
      signature: { algorithm: "Ed25519", keyId } });
    assert.ok(message);
    return EvaluationLabGradeEnvelopeV1.parse({ ...unsigned, grade: gradeValue,
      signature: { algorithm: "Ed25519", keyId, value: sign(null, message, privateKey).toString("base64url") } });
  };
  const envelope = signEnvelope();
  const parseEnvelope = (value: unknown) => {
    const parsed = EvaluationLabGradeEnvelopeV1.safeParse(value);
    return parsed.success ? parsed.data : null;
  };
  const verify = (candidate: unknown, options: { epoch?: string; publicKey?: unknown; now?: string } = {}) =>
    verifyEvaluationLabGradeEnvelopeSignatureV1({ envelope: candidate, parseEnvelope,
      key: options.publicKey ?? key, currentRightsEpoch: options.epoch ?? "4", nowUtc: options.now ?? nowUtc });
  const packet = { tenantId, packetId: grade.packetId, packetDigest: unsigned.packetDigest,
    rubricDigest: grade.rubricDigest, rightsEpoch: "4", evidence: [] };
  const assignment = { tenantId, packetId: grade.packetId, issuer, role: "domain_reviewer", active: true, conflictOfInterest: false };
  const authorize = (candidate: unknown, options: { packet?: unknown; assignment?: unknown; key?: unknown; epoch?: string } = {}) =>
    authorizeEvaluationLabGradeV1({ envelope: candidate, parseEnvelope,
      packet: options.packet ?? packet, assignment: options.assignment ?? assignment,
      key: options.key ?? key, currentRightsEpoch: options.epoch ?? "4", nowUtc });

  it("verifies only the exact Ed25519 signature and current rights epoch", () => {
    assert.deepEqual(verify(envelope), { ok: true, issuer, keyId, rightsEpoch: "4" });
    assert.deepEqual(verify(envelope, { epoch: "5" }), { ok: false, reason: "RIGHTS_EPOCH_STALE" });
  });

  it("rejects changed packet, grade, issuer, or signing-key identity", () => {
    assert.deepEqual(verify({ ...envelope, packetDigest: "d".repeat(64) }), { ok: false, reason: "SIGNATURE_INVALID" });
    assert.deepEqual(verify({ ...envelope, grade: { ...grade, reason: "changed" } }), { ok: false, reason: "SIGNATURE_INVALID" });
    assert.deepEqual(verify(envelope, { publicKey: { ...key, issuer: "ebc21b37-0387-49bd-a9ee-a2dd6f21b751" } }),
      { ok: false, reason: "IDENTITY_MISMATCH" });
    assert.deepEqual(verify({ ...envelope, signature: { ...envelope.signature, keyId: "other-key" } }),
      { ok: false, reason: "IDENTITY_MISMATCH" });
    assert.deepEqual(verify({ ...envelope, signature: { ...envelope.signature, keyId: "alias-key" } },
      { publicKey: { ...key, keyId: "alias-key" } }), { ok: false, reason: "SIGNATURE_INVALID" });
  });

  it("rejects expired or revoked reviewer keys", () => {
    assert.deepEqual(verify(envelope, { now: "2027-01-01T00:00:00.000Z" }), { ok: false, reason: "KEY_NOT_VALID" });
    assert.deepEqual(verify(envelope, { publicKey: { ...key, revokedAtUtc: "2026-12-04T11:59:00.000Z" } }),
      { ok: false, reason: "KEY_NOT_VALID" });
  });

  it("rejects an invalid envelope and malformed key projection", () => {
    assert.deepEqual(verify({ ...envelope, packetDigest: "not-a-digest" }), { ok: false, reason: "ENVELOPE_INVALID" });
    assert.deepEqual(verify(envelope, { publicKey: { ...key, algorithm: "RSA" } }),
      { ok: false, reason: "KEY_PROJECTION_INVALID" });
  });

  it("authorizes only the assigned reviewer and packet evidence", () => {
    assert.deepEqual(authorize(envelope), { ok: true, issuer, keyId, rightsEpoch: "4", modelProxyOnly: false });
    assert.deepEqual(authorize(envelope, { packet: { ...packet, packetDigest: "d".repeat(64) } }),
      { ok: false, reason: "PACKET_UNAUTHORIZED" });
    assert.deepEqual(authorize(envelope, { assignment: { ...assignment, role: "model_judge" } }),
      { ok: false, reason: "REVIEWER_UNASSIGNED" });
    const outside = { digest: "e".repeat(64), schema: "n4-13.hidden-reference.v1" };
    const withOutsideEvidence = signEnvelope({ ...grade, criteria: [{ ...grade.criteria[0]!, evidence: [outside] }] });
    assert.deepEqual(authorize(withOutsideEvidence), { ok: false, reason: "EVIDENCE_OUTSIDE_PACKET" });
  });

  it("accepts class C proxy grades without marking them authoritative", () => {
    const proxy = signEnvelope({ ...grade, method: "C", q: null, score: 0.8, critical: null });
    assert.deepEqual(authorize(proxy, { assignment: { ...assignment, role: "model_judge" } }),
      { ok: true, issuer, keyId, rightsEpoch: "4", modelProxyOnly: true });
    assert.deepEqual(authorize(proxy), { ok: false, reason: "REVIEWER_UNASSIGNED" });
    assert.equal(EvaluationLabGradeEnvelopeV1.safeParse({ ...proxy,
      grade: { ...proxy.grade, q: 1, critical: false } }).success, false);
  });
});
