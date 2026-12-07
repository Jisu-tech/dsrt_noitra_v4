import { canonicalJson, digestJson } from "@noitra/admission";
import { ContextPackBodyV1, ContextPackV1, type ContextPackBodyV1 as ContextPackBody, type ContextPackV1 as ContextPack, type CoverageManifestV1 as CoverageManifest } from "@noitra/contracts/v1";

const MAX_CONTEXT_BODY_BYTES = 32 * 1024;

export type ContextPackValidationV1 =
  | { ok: true; pack: ContextPack }
  | { ok: false; reason: "SCHEMA_INVALID" | "BODY_TOO_LARGE" | "DIGEST_MISMATCH" | "COVERAGE_MANIFEST_DIGEST_MISMATCH" };

export function coverageManifestDigestV1(manifest: Omit<CoverageManifest, "digest">): string {
  return digestJson({ schemaVersion: manifest.schemaVersion, segments: manifest.segments });
}

export function createContextPackV1(bodyValue: unknown): ContextPackValidationV1 {
  const parsed = ContextPackBodyV1.safeParse(bodyValue);
  if (!parsed.success) return { ok: false, reason: "SCHEMA_INVALID" };
  const body = parsed.data;
  if (body.coverageManifest && coverageManifestDigestV1(body.coverageManifest) !== body.coverageManifest.digest) {
    return { ok: false, reason: "COVERAGE_MANIFEST_DIGEST_MISMATCH" };
  }
  if (new TextEncoder().encode(canonicalJson(body)).byteLength > MAX_CONTEXT_BODY_BYTES) {
    return { ok: false, reason: "BODY_TOO_LARGE" };
  }
  return { ok: true, pack: { schemaVersion: 1, digest: digestJson(body), body } };
}

export function validateContextPackV1(value: unknown): ContextPackValidationV1 {
  const parsed = ContextPackV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "SCHEMA_INVALID" };
  if (parsed.data.body.coverageManifest
    && coverageManifestDigestV1(parsed.data.body.coverageManifest) !== parsed.data.body.coverageManifest.digest) {
    return { ok: false, reason: "COVERAGE_MANIFEST_DIGEST_MISMATCH" };
  }
  if (new TextEncoder().encode(canonicalJson(parsed.data.body)).byteLength > MAX_CONTEXT_BODY_BYTES) {
    return { ok: false, reason: "BODY_TOO_LARGE" };
  }
  if (digestJson(parsed.data.body) !== parsed.data.digest) return { ok: false, reason: "DIGEST_MISMATCH" };
  return { ok: true, pack: parsed.data };
}

export function contextPackBodyDigestV1(body: ContextPackBody): string {
  const parsed = ContextPackBodyV1.parse(body);
  return digestJson(parsed);
}

export * from "./chunking.js";
export * from "./ranking.js";
export * from "./query.js";
export * from "./scope.js";
export * from "./ports.js";
export * from "./packing.js";
export * from "./pipeline.js";
export * from "./workload.js";
