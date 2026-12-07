import { Buffer } from "node:buffer";
import type { Pool } from "pg";
import { canonicalJson, digestJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1, ExecutionRequestProofV1 } from "@noitra/contracts/v1";
import {
  ExecutionRequestProofV2,
  ExecutionTokenFitEvidenceV2,
  TokenCounterProfileV2,
} from "@noitra/contracts/v2";
import { verifyExecutionRequestProofV2, verifyExecutionTokenFitEvidenceV2 } from "@noitra/execution";
import { z } from "zod";

const PersistedReceiptV2 = z.strictObject({
  schemaVersion: z.literal(2),
  attemptId: z.uuid(),
  requestProofDigest: z.string().regex(/^[0-9a-f]{64}$/),
  evidenceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  profileDigest: z.string().regex(/^[0-9a-f]{64}$/),
  replayed: z.boolean(),
});

/** Persist the V2 proof sidecar before requesting the endpoint-bound send permit. */
export async function persistExecutionTokenFitProofV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
  legacyRequestProof: unknown;
  requestProofV2: unknown;
  evidenceV2: unknown;
  profile: unknown;
  calibrationBody: unknown;
  canonicalCalibrationBody: string;
}): Promise<z.infer<typeof PersistedReceiptV2>> {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const legacy = ExecutionRequestProofV1.safeParse(input.legacyRequestProof);
  const proof = ExecutionRequestProofV2.safeParse(input.requestProofV2);
  const evidence = ExecutionTokenFitEvidenceV2.safeParse(input.evidenceV2);
  const profile = TokenCounterProfileV2.safeParse(input.profile);
  const workerId = z.uuid().safeParse(input.workerId);
  const attemptId = z.uuid().safeParse(input.attemptId);
  if (!claim.success || claim.data.executionKind !== "model" || !legacy.success || !proof.success
    || !evidence.success || !profile.success || !workerId.success || !attemptId.success
    || legacy.data.attemptId !== attemptId.data || proof.data.attemptId !== attemptId.data
    || proof.data.workspaceId !== claim.data.workspaceId || proof.data.runId !== claim.data.runId
    || proof.data.laneId !== claim.data.laneId || proof.data.nodeId !== claim.data.nodeId
    || proof.data.bindingGeneration !== claim.data.stageGeneration || proof.data.attemptOrdinal !== claim.data.attempt
    || proof.data.requestPayloadDigest !== legacy.data.requestPayloadDigest
    || proof.data.routeBindingDigest !== legacy.data.routeBindingDigest
    || proof.data.tokenFitEvidenceDigest !== evidence.data.digest
    || proof.data.tokenCounterProfileDigest !== digestJson(profile.data)
    || evidence.data.profileDigest !== proof.data.tokenCounterProfileDigest
    || !verifyExecutionRequestProofV2(proof.data) || !verifyExecutionTokenFitEvidenceV2(evidence.data)
    || digestJson(profile.data) !== proof.data.tokenCounterProfileDigest
    || digestJson(input.calibrationBody) !== evidence.data.calibrationDigest
    || canonicalJson(input.calibrationBody) !== input.canonicalCalibrationBody) {
    throw new Error("EXECUTION_TOKEN_FIT_V2_PERSIST_INPUT_INVALID");
  }
  const proofBody = Object.fromEntries(Object.entries(proof.data).filter(([key]) => key !== "digest"));
  const evidenceBody = Object.fromEntries(Object.entries(evidence.data).filter(([key]) => key !== "digest"));
  const proofCanonical = canonicalJson(proofBody);
  const evidenceCanonical = canonicalJson(evidenceBody);
  const profileCanonical = canonicalJson(profile.data);
  const proofDigest = digestJson(proofBody);
  const evidenceDigest = digestJson(evidenceBody);
  const profileDigest = digestJson(profile.data);
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.record_execution_attempt_token_fit_v2($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::text,$7::jsonb,$8::text,$9::bytea,$10::jsonb,$11::text,$12::bytea,$13::jsonb,$14::text,$15::bytea,$16::jsonb,$17::bytea) as receipt",
    [workerId.data, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, attemptId.data,
      legacy.data.digest, JSON.stringify(proofBody), proofDigest, Buffer.from(proofCanonical, "utf8"),
      JSON.stringify(evidenceBody), evidenceDigest, Buffer.from(evidenceCanonical, "utf8"),
      JSON.stringify(profile.data), profileDigest, Buffer.from(profileCanonical, "utf8"),
      JSON.stringify(input.calibrationBody), Buffer.from(input.canonicalCalibrationBody, "utf8")],
  );
  const receipt = PersistedReceiptV2.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.attemptId !== attemptId.data
    || receipt.data.requestProofDigest !== proofDigest || receipt.data.evidenceDigest !== evidenceDigest
    || receipt.data.profileDigest !== profileDigest) {
    throw new Error("EXECUTION_TOKEN_FIT_V2_PERSIST_RECEIPT_INVALID");
  }
  return receipt.data;
}
