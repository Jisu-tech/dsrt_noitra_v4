import { createHash } from "node:crypto";
import { canonicalJson } from "@noitra/admission";
import { EvaluationLabEventEnvelopeV1, EvaluationLabRegistrationV1,
  type EvaluationLabEventEnvelope, type EvaluationLabRegistration } from "@noitra/contracts/v1";

const DOMAIN = "DSRT-NOITRA-N4-13-LAB-EVENT-V1\n";
const REGISTRATION_DOMAIN = "DSRT-NOITRA-N4-13-PREREGISTRATION-V1\n";

/** Compute the canonical frozen-study digest, excluding its untrusted digest field. */
export function evaluationLabRegistrationDigestV1(value: unknown): string | null {
  const parsed = EvaluationLabRegistrationV1.safeParse(value);
  if (!parsed.success) return null;
  const { registrationDigest: _untrustedDigest, ...body } = parsed.data;
  return createHash("sha256").update(REGISTRATION_DOMAIN, "utf8").update(canonicalJson(body), "utf8").digest("hex");
}

/** Verify that a stored preregistration still matches the frozen canonical bytes. */
export function verifyEvaluationLabRegistrationV1(value: unknown): boolean {
  const parsed = EvaluationLabRegistrationV1.safeParse(value);
  if (!parsed.success) return false;
  return evaluationLabRegistrationDigestV1(parsed.data) === parsed.data.registrationDigest;
}

/** Seal a preregistration manifest before it enters the two-person sealing workflow. */
export function sealEvaluationLabRegistrationV1(
  value: Omit<EvaluationLabRegistration, "registrationDigest">,
): EvaluationLabRegistration | null {
  const parsed = EvaluationLabRegistrationV1.safeParse({ ...value, registrationDigest: "0".repeat(64) });
  if (!parsed.success) return null;
  const registrationDigest = evaluationLabRegistrationDigestV1(parsed.data);
  return registrationDigest === null ? null : { ...parsed.data, registrationDigest };
}

/** Compute a lab event's canonical, domain-separated hash. Invalid envelopes are rejected. */
export function evaluationLabEventDigestV1(value: unknown): string | null {
  const parsed = EvaluationLabEventEnvelopeV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest: _untrustedDigest, ...body } = parsed.data;
  return createHash("sha256").update(DOMAIN, "utf8").update(canonicalJson(body), "utf8").digest("hex");
}

export type EvaluationLabEventChainResultV1 =
  | { ok: true; studyId: string; eventCount: number; headDigest: string | null }
  | { ok: false; reason: "EVENT_INVALID" | "DIGEST_MISMATCH" | "CHAIN_BROKEN" | "DUPLICATE_IDEMPOTENCY_KEY"; index: number };

/**
 * Verify a complete ordered event prefix. Persistence must still enforce the same
 * uniqueness and locking constraints transactionally when appending events.
 */
export function verifyEvaluationLabEventChainV1(values: readonly unknown[]): EvaluationLabEventChainResultV1 {
  if (values.length === 0) return { ok: true, studyId: "", eventCount: 0, headDigest: null };
  let studyId: string | undefined;
  let headDigest: string | null = null;
  const idempotencyKeys = new Set<string>();
  for (const [index, value] of values.entries()) {
    const parsed = EvaluationLabEventEnvelopeV1.safeParse(value);
    if (!parsed.success) return { ok: false, reason: "EVENT_INVALID", index };
    const event = parsed.data;
    const calculatedDigest = evaluationLabEventDigestV1(event);
    if (calculatedDigest === null || calculatedDigest !== event.digest) {
      return { ok: false, reason: "DIGEST_MISMATCH", index };
    }
    if (studyId === undefined) studyId = event.studyId;
    const expectedSequence = BigInt(index);
    if (event.studyId !== studyId || BigInt(event.sequence) !== expectedSequence
      || event.previousEventDigest !== headDigest) {
      return { ok: false, reason: "CHAIN_BROKEN", index };
    }
    if (idempotencyKeys.has(event.idempotencyKey)) {
      return { ok: false, reason: "DUPLICATE_IDEMPOTENCY_KEY", index };
    }
    idempotencyKeys.add(event.idempotencyKey);
    headDigest = event.digest;
  }
  return { ok: true, studyId: studyId!, eventCount: values.length, headDigest };
}

/** Build a valid envelope from a body while refusing caller-supplied digest fields. */
export function sealEvaluationLabEventV1(
  value: Omit<EvaluationLabEventEnvelope, "digest">,
): EvaluationLabEventEnvelope | null {
  const unsigned = { ...value, digest: "0".repeat(64) };
  const parsed = EvaluationLabEventEnvelopeV1.safeParse(unsigned);
  if (!parsed.success) return null;
  const digest = evaluationLabEventDigestV1(parsed.data);
  if (digest === null) return null;
  return { ...parsed.data, digest };
}
