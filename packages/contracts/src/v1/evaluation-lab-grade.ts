import { z } from "zod";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);

function isCanonicalBase64Url(value: string): boolean {
  try {
    const binary = atob(value.replace(/-/gu, "+").replace(/_/gu, "/") + "==");
    const canonical = btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/gu, "");
    return binary.length === 64 && canonical === value;
  }
  catch { return false; }
}

/** Exact immutable evidence reference available to the assigned grader. */
export const EvaluationLabGradeEvidenceV1 = z.strictObject({
  digest: Digest,
  schema: Id,
});

/** One rubric criterion, in the frozen rubric's order. */
export const EvaluationLabGradeCriterionV1 = z.strictObject({
  id: Id,
  status: z.enum(["pass", "fail", "unknown", "error", "na"]),
  score: z.number().finite().min(0).max(1).nullable(),
  evidence: z.array(EvaluationLabGradeEvidenceV1).max(64),
});

/**
 * N4-13 GradeV1 payload. This is content only: packet authorization, reviewer
 * rights epoch, signature verification and durable append-only persistence are
 * separate required boundaries.
 */
export const EvaluationLabGradeV1 = z.strictObject({
  packetId: z.uuid(),
  rubricDigest: Digest,
  issuer: z.uuid(),
  revision: z.number().int().min(1).max(2_147_483_647),
  method: z.enum(["A", "B", "C"]),
  q: z.union([z.literal(0), z.literal(1)]).nullable(),
  score: z.number().finite().min(0).max(1).nullable(),
  critical: z.boolean().nullable(),
  criteria: z.array(EvaluationLabGradeCriterionV1).max(128),
  reason: z.string().min(1).max(4096),
  supersedes: Digest.optional(),
}).superRefine((grade, ctx) => {
  if (grade.q === null && grade.method !== "C" && grade.score !== null) {
    ctx.addIssue({ code: "custom", path: ["score"], message: "Unresolved outcomes must not carry a promoted score." });
  }
  if (grade.method === "C" && (grade.q !== null || grade.critical !== null)) {
    ctx.addIssue({ code: "custom", path: ["method"], message: "Model-judgment proxy grades cannot set authoritative outcomes or critical-defect status." });
  }
  const ids = grade.criteria.map((criterion) => criterion.id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: "custom", path: ["criteria"], message: "A grade cannot repeat a rubric criterion." });
  }
});

/**
 * Signed grade transport envelope. This validates the wire shape only; the
 * N4-13 signer authority must still verify the Ed25519 signature, packet
 * authorization, current rights epoch, issuer role and evidence lineage.
 */
export const EvaluationLabGradeEnvelopeV1 = z.strictObject({
  schema: z.literal("urn:noitra:n4-13:grade:v1"),
  tenantId: z.uuid(),
  purpose: z.literal("independent_grade"),
  rightsEpoch: z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
    .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n),
  packetDigest: Digest,
  grade: EvaluationLabGradeV1,
  signature: z.strictObject({
    algorithm: z.literal("Ed25519"),
    keyId: Id,
    value: z.string().regex(/^[A-Za-z0-9_-]{86}$/).refine(isCanonicalBase64Url),
  }),
});

export type EvaluationLabGrade = z.infer<typeof EvaluationLabGradeV1>;
export type EvaluationLabGradeEnvelope = z.infer<typeof EvaluationLabGradeEnvelopeV1>;
