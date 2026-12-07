import { createPrivateKey, createPublicKey, sign as signSignature, verify as verifySignature } from "node:crypto";
import { canonicalJson } from "@noitra/admission";
import {
  EvaluationGateReceiptV1,
  type EvaluationGateReceipt,
} from "@noitra/contracts/v1";
import { z } from "zod";
import { verifyEvaluationGateReceiptV1 } from "./gate-receipts.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const CanonicalUtcMillisecond = z.iso.datetime().refine((value) => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}, "Timestamp must use canonical UTC milliseconds.");

/** Signed identity and receipt binding emitted by a verifier, without task content. */
export const EvaluationGateAttestationBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  verifierRevision: Id,
  keyId: Id,
  receiptDigest: Digest,
  issuedAtUtc: CanonicalUtcMillisecond,
});

export const EvaluationGateAttestationV1 = z.strictObject({
  body: EvaluationGateAttestationBodyV1,
  signatureBase64Url: z.string().regex(/^[A-Za-z0-9_-]{86}$/).refine(isCanonicalBase64Url),
});

/**
 * A secret-free key projection loaded from a trusted, current authority source.
 * This schema validates the projection; it cannot establish that its caller is trusted.
 */
export const EvaluationVerifierPublicKeyV1 = z.strictObject({
  verifierRevision: Id,
  keyId: Id,
  algorithm: z.literal("ed25519"),
  publicKeySpkiBase64Url: z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/).refine(isCanonicalBase64Url),
  validFromUtc: CanonicalUtcMillisecond,
  validUntilUtc: CanonicalUtcMillisecond,
  revokedAtUtc: CanonicalUtcMillisecond.nullable(),
}).refine((key) => Date.parse(key.validFromUtc) < Date.parse(key.validUntilUtc), {
  path: ["validUntilUtc"], message: "Verifier key validity must be a positive half-open interval.",
});

export type EvaluationGateAttestation = z.infer<typeof EvaluationGateAttestationV1>;
export type EvaluationVerifierPublicKey = z.infer<typeof EvaluationVerifierPublicKeyV1>;

export type EvaluationGateAttestationSigningResultV1 =
  | { ok: true; attestation: EvaluationGateAttestation }
  | { ok: false; reason: "INPUT_INVALID" | "RECEIPT_INVALID" | "KEY_PROJECTION_INVALID"
      | "IDENTITY_MISMATCH" | "KEY_NOT_VALID" | "PRIVATE_KEY_INVALID" | "KEY_PAIR_MISMATCH" };

export type EvaluationGateAttestationResultV1 =
  | { ok: true; receipt: EvaluationGateReceipt; verifierRevision: string; keyId: string }
  | { ok: false; reason: "RECEIPT_INVALID" | "ATTESTATION_INVALID" | "KEY_PROJECTION_INVALID"
      | "IDENTITY_MISMATCH" | "KEY_NOT_VALID" | "ATTESTATION_TIME_INVALID" | "SIGNATURE_INVALID" };

const signatureDomain = "DSRT-NOITRA-EVALUATION-GATE-ATTESTATION-V1\n";

function isCanonicalBase64Url(value: string): boolean {
  try { return Buffer.from(value, "base64url").toString("base64url") === value; }
  catch { return false; }
}

const AttestationVerificationInputV1 = z.strictObject({
  receipt: EvaluationGateReceiptV1,
  attestation: EvaluationGateAttestationV1,
  key: EvaluationVerifierPublicKeyV1,
  nowUtc: CanonicalUtcMillisecond,
});

/** Seal the exact canonical attestation body for the verifier's signing service. */
export function evaluationGateAttestationMessageV1(bodyValue: unknown): Uint8Array | null {
  const body = EvaluationGateAttestationBodyV1.safeParse(bodyValue);
  if (!body.success) return null;
  return Buffer.from(signatureDomain + canonicalJson(body.data), "utf8");
}

/**
 * Sign one verified gate receipt with the exact active verifier key.
 *
 * The private key must be supplied by a separately authorized verifier identity,
 * never by a model request, browser client, or the general web role. This helper
 * binds the signature to the receipt and public-key projection, but cannot prove
 * which process or principal called it; that separation is enforced by deployment
 * and secret access policy.
 */
export function signEvaluationGateAttestationV1(inputValue: unknown): EvaluationGateAttestationSigningResultV1 {
  const inputSchema = z.strictObject({
    receipt: EvaluationGateReceiptV1,
    key: EvaluationVerifierPublicKeyV1,
    privateKeyPkcs8Base64Url: z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/)
      .refine(isCanonicalBase64Url),
  });
  const parsed = inputSchema.safeParse(inputValue);
  if (!parsed.success) {
    const value = inputValue as Record<string, unknown> | null;
    if (typeof value === "object" && value !== null && !EvaluationGateReceiptV1.safeParse(value.receipt).success) {
      return { ok: false, reason: "RECEIPT_INVALID" };
    }
    if (typeof value === "object" && value !== null && !EvaluationVerifierPublicKeyV1.safeParse(value.key).success) {
      return { ok: false, reason: "KEY_PROJECTION_INVALID" };
    }
    return { ok: false, reason: "INPUT_INVALID" };
  }

  const { receipt: receiptValue, key, privateKeyPkcs8Base64Url } = parsed.data;
  const receipt = verifyEvaluationGateReceiptV1(receiptValue);
  if (!receipt) return { ok: false, reason: "RECEIPT_INVALID" };
  if (receipt.body.verifierRevision !== key.verifierRevision) return { ok: false, reason: "IDENTITY_MISMATCH" };

  const issuedAtUtc = new Date().toISOString();
  const issuedAtMs = Date.parse(issuedAtUtc);
  const revokedAtMs = key.revokedAtUtc === null ? Number.POSITIVE_INFINITY : Date.parse(key.revokedAtUtc);
  if (issuedAtMs < Date.parse(key.validFromUtc) || issuedAtMs >= Date.parse(key.validUntilUtc)
    || issuedAtMs >= revokedAtMs) return { ok: false, reason: "KEY_NOT_VALID" };

  let privateKey: ReturnType<typeof createPrivateKey>;
  let derivedPublicKey: string;
  try {
    privateKey = createPrivateKey({ key: Buffer.from(privateKeyPkcs8Base64Url, "base64url"), format: "der", type: "pkcs8" });
    if (privateKey.asymmetricKeyType !== "ed25519") return { ok: false, reason: "PRIVATE_KEY_INVALID" };
    derivedPublicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64url");
  } catch {
    return { ok: false, reason: "PRIVATE_KEY_INVALID" };
  }
  if (derivedPublicKey !== key.publicKeySpkiBase64Url) return { ok: false, reason: "KEY_PAIR_MISMATCH" };

  const body = {
    schemaVersion: 1 as const,
    verifierRevision: key.verifierRevision,
    keyId: key.keyId,
    receiptDigest: receipt.digest,
    issuedAtUtc,
  };
  const message = evaluationGateAttestationMessageV1(body);
  if (!message) return { ok: false, reason: "INPUT_INVALID" };
  const attestation = EvaluationGateAttestationV1.safeParse({
    body,
    signatureBase64Url: signSignature(null, message, privateKey).toString("base64url"),
  });
  return attestation.success
    ? { ok: true, attestation: attestation.data }
    : { ok: false, reason: "INPUT_INVALID" };
}

/**
 * Verify a receipt's Ed25519 attestation against one exact key projection.
 * The caller must source that key from an authenticated authority reader and
 * must re-read current revocation state before using this result for a gate.
 */
export function verifyEvaluationGateAttestationV1(inputValue: unknown): EvaluationGateAttestationResultV1 {
  const parsed = AttestationVerificationInputV1.safeParse(inputValue);
  if (!parsed.success) {
    const input = inputValue as Record<string, unknown> | null;
    if (typeof input === "object" && input !== null && !EvaluationGateReceiptV1.safeParse(input.receipt).success) {
      return { ok: false, reason: "RECEIPT_INVALID" };
    }
    if (typeof input === "object" && input !== null && !EvaluationVerifierPublicKeyV1.safeParse(input.key).success) {
      return { ok: false, reason: "KEY_PROJECTION_INVALID" };
    }
    if (typeof input === "object" && input !== null && !CanonicalUtcMillisecond.safeParse(input.nowUtc).success) {
      return { ok: false, reason: "ATTESTATION_TIME_INVALID" };
    }
    return { ok: false, reason: "ATTESTATION_INVALID" };
  }
  const { receipt, attestation, key, nowUtc } = parsed.data;
  const verifiedReceipt = verifyEvaluationGateReceiptV1(receipt);
  if (!verifiedReceipt) return { ok: false, reason: "RECEIPT_INVALID" };

  const body = attestation.body;
  const keyBody = key;
  const nowMs = Date.parse(nowUtc);
  const issuedMs = Date.parse(body.issuedAtUtc);
  const validFromMs = Date.parse(keyBody.validFromUtc);
  const validUntilMs = Date.parse(keyBody.validUntilUtc);
  const revokedAtMs = keyBody.revokedAtUtc === null ? Number.POSITIVE_INFINITY : Date.parse(keyBody.revokedAtUtc);
  if (body.verifierRevision !== verifiedReceipt.body.verifierRevision
    || body.receiptDigest !== verifiedReceipt.digest
    || body.verifierRevision !== keyBody.verifierRevision
    || body.keyId !== keyBody.keyId) {
    return { ok: false, reason: "IDENTITY_MISMATCH" };
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(issuedMs) || !Number.isFinite(validFromMs)
    || !Number.isFinite(validUntilMs) || !(Number.isFinite(revokedAtMs) || revokedAtMs === Number.POSITIVE_INFINITY)
    || issuedMs > nowMs || nowMs < validFromMs || nowMs >= revokedAtMs
    || issuedMs < validFromMs || issuedMs >= validUntilMs || issuedMs >= revokedAtMs) {
    return { ok: false, reason: "KEY_NOT_VALID" };
  }

  const message = evaluationGateAttestationMessageV1(body);
  if (!message) return { ok: false, reason: "ATTESTATION_INVALID" };
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(keyBody.publicKeySpkiBase64Url, "base64url"),
      format: "der",
      type: "spki",
    });
    if (publicKey.asymmetricKeyType !== "ed25519") return { ok: false, reason: "KEY_PROJECTION_INVALID" };
    const signature = Buffer.from(attestation.signatureBase64Url, "base64url");
    if (signature.byteLength !== 64 || !verifySignature(null, message, publicKey, signature)) {
      return { ok: false, reason: "SIGNATURE_INVALID" };
    }
  } catch {
    return { ok: false, reason: "KEY_PROJECTION_INVALID" };
  }
  return { ok: true, receipt: verifiedReceipt, verifierRevision: body.verifierRevision, keyId: body.keyId };
}
