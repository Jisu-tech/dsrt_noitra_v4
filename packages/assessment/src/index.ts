import { canonicalJson, digestJson } from "@noitra/admission";
import { AssessmentBodyV1, AssessmentV1, type AssessmentBodyV1 as AssessmentBody, type AssessmentV1 as Assessment } from "@noitra/contracts/v1";

const MAX_ASSESSMENT_BYTES = 64 * 1024;

export type AssessmentValidationV1 =
  | { ok: true; assessment: Assessment }
  | { ok: false; reason: "SCHEMA_INVALID" | "BODY_TOO_LARGE" | "DIGEST_MISMATCH" };

export function createAssessmentV1(bodyValue: unknown): AssessmentValidationV1 {
  const parsed = AssessmentBodyV1.safeParse(bodyValue);
  if (!parsed.success) return { ok: false, reason: "SCHEMA_INVALID" };
  const body = parsed.data;
  if (new TextEncoder().encode(canonicalJson(body)).byteLength > MAX_ASSESSMENT_BYTES) {
    return { ok: false, reason: "BODY_TOO_LARGE" };
  }
  return { ok: true, assessment: { schemaVersion: 1, digest: digestJson(body), body } };
}

export function validateAssessmentV1(value: unknown): AssessmentValidationV1 {
  const parsed = AssessmentV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "SCHEMA_INVALID" };
  if (new TextEncoder().encode(canonicalJson(parsed.data.body)).byteLength > MAX_ASSESSMENT_BYTES) {
    return { ok: false, reason: "BODY_TOO_LARGE" };
  }
  if (digestJson(parsed.data.body) !== parsed.data.digest) return { ok: false, reason: "DIGEST_MISMATCH" };
  return { ok: true, assessment: parsed.data };
}

export function assessmentBodyDigestV1(body: AssessmentBody): string {
  const parsed = AssessmentBodyV1.parse(body);
  return digestJson(parsed);
}

export * from "./deterministic.js";
