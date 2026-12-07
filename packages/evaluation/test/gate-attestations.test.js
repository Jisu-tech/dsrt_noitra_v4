import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  sealEvaluationGateReceiptV1,
  signEvaluationGateAttestationV1,
  verifyEvaluationGateAttestationV1,
} from "../dist/index.js";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (letter) => letter.repeat(64);

function keyPair() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKeyPkcs8Base64Url: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
    publicKeySpkiBase64Url: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
  };
}

function verifierKey(publicKeySpkiBase64Url, overrides = {}) {
  const now = Date.now();
  return {
    verifierRevision: "verifier.deterministic.v1",
    keyId: "key.current.v1",
    algorithm: "ed25519",
    publicKeySpkiBase64Url,
    validFromUtc: new Date(now - 60_000).toISOString(),
    validUntilUtc: new Date(now + 60 * 60_000).toISOString(),
    revokedAtUtc: null,
    ...overrides,
  };
}

function receipt(verifierRevision = "verifier.deterministic.v1") {
  return sealEvaluationGateReceiptV1({
    schemaVersion: 1,
    runId: uuid(1),
    laneId: uuid(2),
    stageGeneration: 1,
    gateId: "gate.required",
    gateRevision: "gate.required.v1",
    obligationIds: ["obligation.required"],
    targetArtifactDigest: digest("a"),
    subjectManifestDigest: digest("b"),
    intakeDigest: digest("c"),
    rubricDigest: digest("d"),
    scopeDigest: digest("e"),
    verifierRevision,
    independencePolicyRevision: null,
    evidenceRefs: ["artifact.output.v1"],
    verdict: "pass",
    reasonCodes: [],
  });
}

test("signs an exact receipt only with the matching active Ed25519 key", () => {
  const pair = keyPair();
  const key = verifierKey(pair.publicKeySpkiBase64Url);
  const target = receipt();
  const signed = signEvaluationGateAttestationV1({ receipt: target, key,
    privateKeyPkcs8Base64Url: pair.privateKeyPkcs8Base64Url });
  assert.equal(signed.ok, true);
  assert.equal(signed.attestation.body.receiptDigest, target.digest);
  assert.equal(signed.attestation.body.verifierRevision, key.verifierRevision);
  assert.equal(signed.attestation.body.keyId, key.keyId);
  assert.equal(Object.hasOwn(signed.attestation, "privateKeyPkcs8Base64Url"), false);
  assert.deepEqual(verifyEvaluationGateAttestationV1({ receipt: target, key,
    attestation: signed.attestation, nowUtc: new Date().toISOString() }), {
    ok: true, receipt: target, verifierRevision: key.verifierRevision, keyId: key.keyId,
  });
});

test("rejects a private key that does not match the registered public projection", () => {
  const registered = keyPair();
  const other = keyPair();
  const result = signEvaluationGateAttestationV1({ receipt: receipt(),
    key: verifierKey(registered.publicKeySpkiBase64Url),
    privateKeyPkcs8Base64Url: other.privateKeyPkcs8Base64Url });
  assert.deepEqual(result, { ok: false, reason: "KEY_PAIR_MISMATCH" });
});

test("rejects malformed private key material without returning key bytes", () => {
  const pair = keyPair();
  const result = signEvaluationGateAttestationV1({ receipt: receipt(),
    key: verifierKey(pair.publicKeySpkiBase64Url), privateKeyPkcs8Base64Url: "bm90LWEtcHJpdmF0ZS1rZXk" });
  assert.deepEqual(result, { ok: false, reason: "PRIVATE_KEY_INVALID" });
  assert.equal(JSON.stringify(result).includes("bm90LWEtcHJpdmF0ZS1rZXk"), false);
});

test("refuses signing with an expired or revoked verifier key", () => {
  const pair = keyPair();
  const expired = verifierKey(pair.publicKeySpkiBase64Url, {
    validUntilUtc: new Date(Date.now() - 1_000).toISOString(),
  });
  assert.deepEqual(signEvaluationGateAttestationV1({ receipt: receipt(), key: expired,
    privateKeyPkcs8Base64Url: pair.privateKeyPkcs8Base64Url }), { ok: false, reason: "KEY_NOT_VALID" });

  const revoked = verifierKey(pair.publicKeySpkiBase64Url, {
    revokedAtUtc: new Date(Date.now() - 1_000).toISOString(),
  });
  assert.deepEqual(signEvaluationGateAttestationV1({ receipt: receipt(), key: revoked,
    privateKeyPkcs8Base64Url: pair.privateKeyPkcs8Base64Url }), { ok: false, reason: "KEY_NOT_VALID" });
});

test("rejects invalid receipt integrity and verifier identity before signing", () => {
  const pair = keyPair();
  const key = verifierKey(pair.publicKeySpkiBase64Url);
  const validReceipt = receipt();
  assert.deepEqual(signEvaluationGateAttestationV1({ receipt: { ...validReceipt, digest: digest("f") }, key,
    privateKeyPkcs8Base64Url: pair.privateKeyPkcs8Base64Url }), { ok: false, reason: "RECEIPT_INVALID" });
  assert.deepEqual(signEvaluationGateAttestationV1({ receipt: receipt("verifier.other.v1"), key,
    privateKeyPkcs8Base64Url: pair.privateKeyPkcs8Base64Url }), { ok: false, reason: "IDENTITY_MISMATCH" });
});

test("tampered signatures do not verify", () => {
  const pair = keyPair();
  const key = verifierKey(pair.publicKeySpkiBase64Url);
  const target = receipt();
  const signed = signEvaluationGateAttestationV1({ receipt: target, key,
    privateKeyPkcs8Base64Url: pair.privateKeyPkcs8Base64Url });
  assert.equal(signed.ok, true);
  const changedSignature = `${signed.attestation.signatureBase64Url[0] === "A" ? "B" : "A"}${signed.attestation.signatureBase64Url.slice(1)}`;
  const result = verifyEvaluationGateAttestationV1({ receipt: target, key,
    attestation: { ...signed.attestation, signatureBase64Url: changedSignature }, nowUtc: new Date().toISOString() });
  assert.deepEqual(result, { ok: false, reason: "SIGNATURE_INVALID" });
});
