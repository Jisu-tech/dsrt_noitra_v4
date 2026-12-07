import { createPublicKey, verify as verifySignature } from "node:crypto";
import { canonicalJson } from "@noitra/admission";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/u);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const Uuid = z.uuid();
const CanonicalUtcMillisecond = z.iso.datetime().refine((value) => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
});
const PublicKeyProjectionV1 = z.strictObject({
  keyId: Id,
  issuer: Uuid,
  algorithm: z.literal("Ed25519"),
  publicKeySpkiBase64Url: z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/u).refine(isCanonicalBase64Url),
  validFromUtc: CanonicalUtcMillisecond,
  validUntilUtc: CanonicalUtcMillisecond,
  revokedAtUtc: CanonicalUtcMillisecond.nullable(),
}).refine((key) => Date.parse(key.validFromUtc) < Date.parse(key.validUntilUtc), {
  path: ["validUntilUtc"], message: "Key validity must be a positive half-open interval.",
});

type ParsedGradeBody = {
  schema: "urn:noitra:n4-13:grade:v1";
  tenantId: string;
  purpose: "independent_grade";
  rightsEpoch: string;
  packetDigest: string;
  grade: object & {
    issuer: string; packetId: string; rubricDigest: string;
    method: "A" | "B" | "C"; q: 0 | 1 | null;
    critical: boolean | null;
    criteria: readonly { evidence: readonly { digest: string; schema: string }[] }[];
  };
};

type ParsedGradeEnvelope = ParsedGradeBody & {
  signature: { algorithm: "Ed25519"; keyId: string; value: string };
};
type GradeSignatureMessageInput = ParsedGradeBody & {
  signature: { algorithm: "Ed25519"; keyId: string };
};

type ParseGradeEnvelope = (value: unknown) => ParsedGradeEnvelope | null;

export type GradeSignatureVerificationResultV1 =
  | { ok: true; issuer: string; keyId: string; rightsEpoch: string }
  | { ok: false; reason: "ENVELOPE_INVALID" | "KEY_PROJECTION_INVALID" | "IDENTITY_MISMATCH"
      | "RIGHTS_EPOCH_STALE" | "KEY_NOT_VALID" | "SIGNATURE_INVALID" };

export type GradeAuthorizationResultV1 =
  | { ok: true; issuer: string; keyId: string; rightsEpoch: string; modelProxyOnly: boolean }
  | { ok: false; reason: "ENVELOPE_INVALID" | "KEY_PROJECTION_INVALID" | "IDENTITY_MISMATCH"
      | "RIGHTS_EPOCH_STALE" | "KEY_NOT_VALID" | "SIGNATURE_INVALID" | "PACKET_UNAUTHORIZED"
      | "REVIEWER_UNASSIGNED" | "EVIDENCE_OUTSIDE_PACKET" };

const AuthorizedPacketV1 = z.strictObject({
  tenantId: Uuid,
  packetId: Uuid,
  packetDigest: Digest,
  rubricDigest: Digest,
  rightsEpoch: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
  evidence: z.array(z.strictObject({ digest: Digest, schema: Id })).max(512),
});
const GradeAssignmentV1 = z.strictObject({
  tenantId: Uuid,
  packetId: Uuid,
  issuer: Uuid,
  role: z.enum(["objective_validator", "domain_reviewer", "model_judge", "adjudicator"]),
  active: z.literal(true),
  conflictOfInterest: z.literal(false),
});

const signatureDomain = "DSRT-NOITRA-N4-13-GRADE-V1\n";

/**
 * Build the sole permitted signature message. The caller must parse the complete
 * envelope with EvaluationLabGradeEnvelopeV1 before passing its data here.
 */
export function evaluationLabGradeSignatureMessageV1(envelope: GradeSignatureMessageInput): Uint8Array | null {
  if (envelope.schema !== "urn:noitra:n4-13:grade:v1" || envelope.purpose !== "independent_grade"
    || !Uuid.safeParse(envelope.tenantId).success || !/^(0|[1-9][0-9]{0,18})$/u.test(envelope.rightsEpoch)
    || BigInt(envelope.rightsEpoch) > 9_223_372_036_854_775_807n
    || !Digest.safeParse(envelope.packetDigest).success || !Uuid.safeParse(envelope.grade.issuer).success
    || envelope.signature.algorithm !== "Ed25519" || !Id.safeParse(envelope.signature.keyId).success
    || !Digest.safeParse(envelope.grade.rubricDigest).success || !Uuid.safeParse(envelope.grade.packetId).success) return null;
  const body = {
    schema: envelope.schema,
    tenantId: envelope.tenantId,
    purpose: envelope.purpose,
    rightsEpoch: envelope.rightsEpoch,
    packetDigest: envelope.packetDigest,
    grade: envelope.grade,
    signature: { algorithm: envelope.signature.algorithm, keyId: envelope.signature.keyId },
  };
  try { return Buffer.from(`${signatureDomain}${canonicalJson(body)}`, "utf8"); }
  catch { return null; }
}

/**
 * Verify the exact grade envelope against one current public-key projection and
 * independently read tenant rights epoch. This does not itself establish that
 * either projection came from the trusted database or authorize packet evidence.
 */
export function verifyEvaluationLabGradeEnvelopeSignatureV1(input: {
  envelope: unknown;
  parseEnvelope: ParseGradeEnvelope;
  key: unknown;
  currentRightsEpoch: string;
  nowUtc: string;
}): GradeSignatureVerificationResultV1 {
  const envelope = input.parseEnvelope(input.envelope);
  if (!envelope || envelope.schema !== "urn:noitra:n4-13:grade:v1" || envelope.purpose !== "independent_grade"
    || !Uuid.safeParse(envelope.tenantId).success || !Digest.safeParse(envelope.packetDigest).success
    || !/^(0|[1-9][0-9]{0,18})$/u.test(envelope.rightsEpoch)
    || BigInt(envelope.rightsEpoch) > 9_223_372_036_854_775_807n
    || !Uuid.safeParse(envelope.grade.issuer).success
    || !Digest.safeParse(envelope.grade.rubricDigest).success
    || !Uuid.safeParse(envelope.grade.packetId).success
    || !envelope.signature || envelope.signature.algorithm !== "Ed25519"
    || !Id.safeParse(envelope.signature.keyId).success
    || !isCanonicalSignature(envelope.signature.value)) return { ok: false, reason: "ENVELOPE_INVALID" };
  const keyResult = PublicKeyProjectionV1.safeParse(input.key);
  if (!keyResult.success) return { ok: false, reason: "KEY_PROJECTION_INVALID" };
  const key = keyResult.data;
  if (envelope.grade.issuer !== key.issuer || envelope.signature.keyId !== key.keyId) {
    return { ok: false, reason: "IDENTITY_MISMATCH" };
  }
  if (!/^(0|[1-9][0-9]{0,18})$/u.test(input.currentRightsEpoch)
    || BigInt(input.currentRightsEpoch) !== BigInt(envelope.rightsEpoch)) {
    return { ok: false, reason: "RIGHTS_EPOCH_STALE" };
  }
  const now = CanonicalUtcMillisecond.safeParse(input.nowUtc);
  if (!now.success) return { ok: false, reason: "KEY_NOT_VALID" };
  const nowMs = Date.parse(now.data);
  const revokedAtMs = key.revokedAtUtc === null ? Number.POSITIVE_INFINITY : Date.parse(key.revokedAtUtc);
  if (nowMs < Date.parse(key.validFromUtc) || nowMs >= Date.parse(key.validUntilUtc) || nowMs >= revokedAtMs) {
    return { ok: false, reason: "KEY_NOT_VALID" };
  }
  const message = evaluationLabGradeSignatureMessageV1(envelope);
  if (!message) return { ok: false, reason: "ENVELOPE_INVALID" };
  try {
    const publicKey = createPublicKey({ key: Buffer.from(key.publicKeySpkiBase64Url, "base64url"), format: "der", type: "spki" });
    if (publicKey.asymmetricKeyType !== "ed25519"
      || !verifySignature(null, message, publicKey, Buffer.from(envelope.signature.value, "base64url"))) {
      return { ok: false, reason: "SIGNATURE_INVALID" };
    }
  } catch {
    return { ok: false, reason: "KEY_PROJECTION_INVALID" };
  }
  return { ok: true, issuer: key.issuer, keyId: key.keyId, rightsEpoch: envelope.rightsEpoch };
}

/**
 * Authorize a signature against a trusted packet projection and explicit grader
 * assignment. Callers must load all three authority records (packet, assignment,
 * current rights epoch) from the independent lab database in the same transaction.
 */
export function authorizeEvaluationLabGradeV1(input: {
  envelope: unknown;
  parseEnvelope: ParseGradeEnvelope;
  packet: unknown;
  assignment: unknown;
  key: unknown;
  currentRightsEpoch: string;
  nowUtc: string;
}): GradeAuthorizationResultV1 {
  const envelope = input.parseEnvelope(input.envelope);
  const packet = AuthorizedPacketV1.safeParse(input.packet);
  const assignment = GradeAssignmentV1.safeParse(input.assignment);
  if (!envelope) return { ok: false, reason: "ENVELOPE_INVALID" };
  if (!packet.success || !assignment.success) return { ok: false, reason: "PACKET_UNAUTHORIZED" };
  const packetAuthority = packet.data;
  const grader = assignment.data;
  if (envelope.tenantId !== packetAuthority.tenantId || envelope.grade.packetId !== packetAuthority.packetId
    || envelope.packetDigest !== packetAuthority.packetDigest || envelope.grade.rubricDigest !== packetAuthority.rubricDigest
    || envelope.rightsEpoch !== packetAuthority.rightsEpoch || envelope.tenantId !== grader.tenantId
    || envelope.grade.packetId !== grader.packetId || envelope.grade.issuer !== grader.issuer) {
    return { ok: false, reason: "PACKET_UNAUTHORIZED" };
  }
  const allowedRoleForMethod = envelope.grade.method === "A" ? grader.role === "objective_validator"
    : envelope.grade.method === "B" ? grader.role === "domain_reviewer" || grader.role === "adjudicator"
      : grader.role === "model_judge" && envelope.grade.q === null && envelope.grade.critical === null;
  if (!allowedRoleForMethod) return { ok: false, reason: "REVIEWER_UNASSIGNED" };
  const allowedEvidence = new Set(packetAuthority.evidence.map((item) => `${item.digest}:${item.schema}`));
  if (envelope.grade.criteria.some((criterion) => criterion.evidence.some((item) => !allowedEvidence.has(`${item.digest}:${item.schema}`)))) {
    return { ok: false, reason: "EVIDENCE_OUTSIDE_PACKET" };
  }
  const verified = verifyEvaluationLabGradeEnvelopeSignatureV1({ envelope: input.envelope,
    parseEnvelope: input.parseEnvelope, key: input.key, currentRightsEpoch: input.currentRightsEpoch, nowUtc: input.nowUtc });
  if (!verified.ok) return verified;
  return { ...verified, modelProxyOnly: envelope.grade.method === "C" };
}

function isCanonicalSignature(value: string): boolean {
  return /^[A-Za-z0-9_-]{86}$/u.test(value) && isCanonicalBase64Url(value);
}

function isCanonicalBase64Url(value: string): boolean {
  try { return Buffer.from(value, "base64url").toString("base64url") === value; }
  catch { return false; }
}
