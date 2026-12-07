import { canonicalJson, digestJson } from "@noitra/admission";
import {
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
} from "@noitra/contracts/v1";
import type {
  EvaluationGateAssessmentInput,
  EvaluationGateAssessmentResult,
} from "@noitra/contracts/v1";
import {
  assessEvaluationGateReceiptsV1,
  EvaluationGateAttestationV1,
  verifyEvaluationGateAssessmentV1,
} from "@noitra/evaluation";
import { z } from "zod";
import { verifyPersistedEvaluationGateAttestationV1 } from "./evaluation-verifier-authority.js";

export const PersistedAssessmentV1 = z.strictObject({
  schemaVersion: z.literal(1),
  evaluationId: z.uuid(),
  inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  resultDigest: z.string().regex(/^[0-9a-f]{64}$/),
  overall: z.enum(["all_pass", "failed", "incomplete"]),
  interpretation: z.literal("receipt_binding_only"),
  replayed: z.boolean(),
});

export type EvaluationPersistenceQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ assessment?: unknown; key?: unknown; authorization?: unknown }> }>;

export type PersistEvaluationAssessmentResultV1 =
  | { ok: false; reason: "INPUT_INVALID" | "ASSESSMENT_INVALID" | "ATTESTATION_SET_INVALID"
      | "ATTESTATION_INVALID" | "VERIFIER_KEY_UNAVAILABLE" | "PERSISTENCE_ACK_INVALID" }
  | { ok: true; assessment: z.infer<typeof PersistedAssessmentV1> };

/**
 * Persist only the deterministic receipt-binding assessment. This helper does not
 * authenticate the candidate subject, evidence source, or grant release authority.
 * Every receipt must have a signature verified against the current database key
 * projection before the dedicated-verifier attestation persistence command is called.
 */
export async function persistEvaluationAssessmentV1(
  query: EvaluationPersistenceQueryV1,
  workspaceId: string,
  inputValue: unknown,
  attestationValues: unknown,
  job: { jobId: string; leaseFence: string; authorizationId: string },
): Promise<PersistEvaluationAssessmentResultV1> {
  const workspace = z.uuid().safeParse(workspaceId);
  const parsedInput = EvaluationGateAssessmentInputV1.safeParse(inputValue);
  const parsedAttestations = z.array(EvaluationGateAttestationV1).max(256).safeParse(attestationValues);
  if (!workspace.success || !parsedInput.success) return { ok: false, reason: "INPUT_INVALID" };
  const jobIdentity = z.object({ jobId: z.uuid(), leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
    authorizationId: z.uuid() }).safeParse(job);
  if (!jobIdentity.success || BigInt(jobIdentity.data.leaseFence) > 9_223_372_036_854_775_807n) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  if (!parsedAttestations.success || parsedAttestations.data.length !== parsedInput.data.receipts.length) {
    return { ok: false, reason: "ATTESTATION_SET_INVALID" };
  }

  const input: EvaluationGateAssessmentInput = parsedInput.data;
  for (let index = 0; index < input.receipts.length; index += 1) {
    const receipt = input.receipts[index]!;
    const attestation = parsedAttestations.data[index]!;
    if (attestation.body.receiptDigest !== receipt.digest
      || attestation.body.verifierRevision !== receipt.body.verifierRevision) {
      return { ok: false, reason: "ATTESTATION_INVALID" };
    }
    const verified = await verifyPersistedEvaluationGateAttestationV1({
      query,
      receiptValue: receipt,
      attestationValue: attestation,
    });
    if (!verified.ok) return { ok: false, reason: verified.reason === "KEY_UNAVAILABLE"
      ? "VERIFIER_KEY_UNAVAILABLE" : "ATTESTATION_INVALID" };
  }

  const resultValue = assessEvaluationGateReceiptsV1(input);
  const parsedResult = EvaluationGateAssessmentResultV1.safeParse(resultValue);
  if (!parsedResult.success || !verifyEvaluationGateAssessmentV1(input, parsedResult.data)) {
    return { ok: false, reason: "ASSESSMENT_INVALID" };
  }
  const result: EvaluationGateAssessmentResult = parsedResult.data;
  const { digest: resultBodyDigest, ...resultBody } = result;
  if (digestJson(resultBody) !== resultBodyDigest) return { ok: false, reason: "ASSESSMENT_INVALID" };
  const canonicalInput = Buffer.from(canonicalJson(input), "utf8");
  const canonicalResult = Buffer.from(canonicalJson(result), "utf8");
  const canonicalResultBody = Buffer.from(canonicalJson(resultBody), "utf8");
  const canonicalReceipts = input.receipts.map((receipt) => Buffer.from(canonicalJson(receipt.body), "utf8"));
  const canonicalAttestations = parsedAttestations.data.map((attestation) => Buffer.from(canonicalJson(attestation), "utf8"));

  const persisted = await query(
    "select private.persist_authorized_evaluation_verifier_assessment_v1($1::uuid,$2::bigint,$3::uuid,$4::uuid,$5::jsonb,$6::bytea,$7::text,$8::jsonb,$9::bytea,$10::bytea,$11::bytea[],$12::text,$13::jsonb,$14::bytea[]) as assessment",
    [jobIdentity.data.jobId, jobIdentity.data.leaseFence, jobIdentity.data.authorizationId, workspace.data,
      input, canonicalInput, digestJson(input), result, canonicalResult,
      canonicalResultBody, canonicalReceipts, digestJson(result), parsedAttestations.data, canonicalAttestations],
  );
  const acknowledgement = PersistedAssessmentV1.safeParse(persisted.rows[0]?.assessment);
  if (!acknowledgement.success || acknowledgement.data.inputDigest !== digestJson(input)
    || acknowledgement.data.resultDigest !== digestJson(result)
    || acknowledgement.data.overall !== result.overall) {
    return { ok: false, reason: "PERSISTENCE_ACK_INVALID" };
  }
  return { ok: true, assessment: acknowledgement.data };
}
