import { EvaluationGateAssessmentInputV1 } from "@noitra/contracts/v1";
import { digestJson } from "@noitra/admission";
import { signEvaluationGateAttestationV1 } from "@noitra/evaluation";
import { z } from "zod";
import { persistEvaluationAssessmentV1 } from "./evaluation-persistence.js";
import type { EvaluationPersistenceQueryV1, PersistedAssessmentV1 } from "./evaluation-persistence.js";
import { readCurrentEvaluationVerifierKeyV1 } from "./evaluation-verifier-authority.js";
import type { EvaluationVerifierAuthorityQueryV1 } from "./evaluation-verifier-authority.js";

const SigningIdentityV1 = z.strictObject({
  keyId: z.string().min(1).max(128),
  privateKeyPkcs8Base64Url: z.string().length(64).regex(/^[A-Za-z0-9_-]{64}$/),
});

/**
 * This boundary deliberately accepts a secret authority as a dependency. The
 * general worker must not implement that dependency by reading a browser value,
 * model output, or general-purpose worker environment variable. Production
 * wiring requires a separately authorized verifier principal and managed secret
 * source. No key material is returned, persisted, or logged here.
 */
export type EvaluationVerifierSigningQueryV1 = EvaluationPersistenceQueryV1 & EvaluationVerifierAuthorityQueryV1;
export type EvaluationVerifierSecretResolverV1 = (input: { verifierRevision: string }) => Promise<unknown>;
/**
 * Authorization returned by the database only after the dedicated verifier
 * presents its current leased job fence and the settled candidate bytes and
 * registered policy digests. The database binds this projection to the job;
 * the signing path independently checks every receipt and key.
 */
export const EvaluationReceiptAuthorizationV1 = z.strictObject({
  schemaVersion: z.literal(1),
  authorizationId: z.uuid(),
  workspaceId: z.uuid(),
  assessmentInputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  candidateBytesDigest: z.string().regex(/^[0-9a-f]{64}$/),
  policyDigest: z.string().regex(/^[0-9a-f]{64}$/),
  verifierProcessIdentity: z.literal("noitra_verifier"),
  authorizedAtUtc: z.iso.datetime(),
});

export type SignAndPersistEvaluationAssessmentResultV1 =
  | { ok: false; reason: "INPUT_INVALID" | "VERIFIER_SECRET_UNAVAILABLE" | "VERIFIER_KEY_UNAVAILABLE"
      | "RECEIPT_SET_UNAUTHORIZED" | "SIGNING_FAILED" | "PERSISTENCE_FAILED" | "PERSISTENCE_REJECTED" }
  | { ok: true; assessment: z.infer<typeof PersistedAssessmentV1> };

/**
 * Sign exact gate receipts and pass them to the persistence verifier. The
 * database issues a digest-bound authorization only for the current
 * dedicated-verifier lease; a caller-supplied object cannot authorize signing.
 * Persistence independently reloads current public keys and verifies signatures.
 * This helper does not authenticate a candidate, grant release authority, or
 * make evaluation results production-qualified.
 */
export async function signAndPersistEvaluationAssessmentV1(input: {
  query: EvaluationVerifierSigningQueryV1;
  workspaceId: string;
  assessmentInput: unknown;
  job: { jobId: string; leaseFence: string; candidateBytesDigest: string; policyDigest: string };
  resolveVerifierSecret: EvaluationVerifierSecretResolverV1;
}): Promise<SignAndPersistEvaluationAssessmentResultV1> {
  const workspace = z.uuid().safeParse(input.workspaceId);
  const parsedInput = EvaluationGateAssessmentInputV1.safeParse(input.assessmentInput);
  if (!workspace.success || !parsedInput.success) return { ok: false, reason: "INPUT_INVALID" };
  const job = z.object({ jobId: z.uuid(), leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
    candidateBytesDigest: z.string().regex(/^[0-9a-f]{64}$/), policyDigest: z.string().regex(/^[0-9a-f]{64}$/) })
    .safeParse(input.job);
  if (typeof input.resolveVerifierSecret !== "function" || !job.success
    || BigInt(job.data.leaseFence) > 9_223_372_036_854_775_807n) {
    return { ok: false, reason: "RECEIPT_SET_UNAUTHORIZED" };
  }

  let authorizationValue: unknown;
  try {
    const authorized = await input.query(
      "select private.authorize_evaluation_verifier_assessment_v1($1::uuid,$2::bigint,$3::text,$4::text,$5::text) as authorization",
      [job.data.jobId, job.data.leaseFence, digestJson(parsedInput.data), job.data.candidateBytesDigest, job.data.policyDigest]);
    authorizationValue = authorized.rows[0]?.authorization;
  } catch {
    return { ok: false, reason: "RECEIPT_SET_UNAUTHORIZED" };
  }
  const authorization = EvaluationReceiptAuthorizationV1.safeParse(authorizationValue);
  if (!authorization.success || authorization.data.workspaceId !== workspace.data
    || authorization.data.assessmentInputDigest !== digestJson(parsedInput.data)
    || authorization.data.candidateBytesDigest !== job.data.candidateBytesDigest
    || authorization.data.policyDigest !== job.data.policyDigest) {
    return { ok: false, reason: "RECEIPT_SET_UNAUTHORIZED" };
  }

  const attestations = [];
  for (const receipt of parsedInput.data.receipts) {
    let secretValue: unknown;
    try {
      secretValue = await input.resolveVerifierSecret({ verifierRevision: receipt.body.verifierRevision });
    } catch {
      return { ok: false, reason: "VERIFIER_SECRET_UNAVAILABLE" };
    }
    const secret = SigningIdentityV1.safeParse(secretValue);
    if (!secret.success) return { ok: false, reason: "VERIFIER_SECRET_UNAVAILABLE" };

    let keyProjection: Awaited<ReturnType<typeof readCurrentEvaluationVerifierKeyV1>>;
    try {
      keyProjection = await readCurrentEvaluationVerifierKeyV1({
        query: input.query,
        verifierRevision: receipt.body.verifierRevision,
        keyId: secret.data.keyId,
      });
    } catch {
      return { ok: false, reason: "VERIFIER_KEY_UNAVAILABLE" };
    }
    if (!keyProjection) return { ok: false, reason: "VERIFIER_KEY_UNAVAILABLE" };

    try {
      const signed = signEvaluationGateAttestationV1({
        receipt,
        key: keyProjection.key,
        privateKeyPkcs8Base64Url: secret.data.privateKeyPkcs8Base64Url,
      });
      if (!signed.ok) return { ok: false, reason: "SIGNING_FAILED" };
      attestations.push(signed.attestation);
    } catch {
      return { ok: false, reason: "SIGNING_FAILED" };
    }
  }

  try {
    const persisted = await persistEvaluationAssessmentV1(input.query, workspace.data, parsedInput.data, attestations,
      { jobId: job.data.jobId, leaseFence: job.data.leaseFence, authorizationId: authorization.data.authorizationId });
    if (!persisted.ok) return { ok: false, reason: "PERSISTENCE_REJECTED" };
    return { ok: true, assessment: persisted.assessment };
  } catch {
    // Authority, secret store, signer, and persistence errors fail closed without
    // leaking provider, database, or secret-bearing error details.
    return { ok: false, reason: "PERSISTENCE_FAILED" };
  }
}
