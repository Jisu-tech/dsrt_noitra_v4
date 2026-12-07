import { Buffer } from "node:buffer";
import type { Pool } from "pg";
import { canonicalJson, digestJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import {
  ProviderTokenUsageObservationV1,
  TokenCounterProfileV1,
} from "@noitra/planning";
import { z } from "zod";

const PersistedReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  profileDigest: z.string().regex(/^[0-9a-f]{64}$/),
  observationDigest: z.string().regex(/^[0-9a-f]{64}$/),
  replayed: z.boolean(),
});

/** Persist one independently checked, content-free sample under the live attempt lease. */
export async function persistExecutionTokenCalibrationObservationV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
  profile: unknown;
  observation: unknown;
}): Promise<{ attemptId: string; profileDigest: string; observationDigest: string; replayed: boolean }> {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const workerId = z.uuid().safeParse(input.workerId);
  const attemptId = z.uuid().safeParse(input.attemptId);
  const profile = TokenCounterProfileV1.safeParse(input.profile);
  const observation = ProviderTokenUsageObservationV1.safeParse(input.observation);
  if (!claim.success || claim.data.executionKind !== "model" || !workerId.success || !attemptId.success
    || !profile.success || !observation.success || observation.data.attemptId !== attemptId.data
    || observation.data.observationId !== attemptId.data || observation.data.profileDigest !== digestJson(profile.data)
    || observation.data.modalityProfileDigest !== profile.data.modalityProfileDigest) {
    throw new Error("EXECUTION_TOKEN_FIT_PERSIST_INPUT_INVALID");
  }
  const profileCanonical = canonicalJson(profile.data);
  const observationCanonical = canonicalJson(observation.data);
  const profileDigest = digestJson(profile.data);
  const observationDigest = digestJson(observation.data);
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.record_execution_token_fit_calibration_sample($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::text,$8::bytea,$9::jsonb,$10::text,$11::bytea) as receipt",
    [workerId.data, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, attemptId.data,
      profileCanonical, profileDigest, Buffer.from(profileCanonical, "utf8"),
      observationCanonical, observationDigest, Buffer.from(observationCanonical, "utf8")],
  );
  const receipt = PersistedReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.attemptId !== attemptId.data
    || receipt.data.profileDigest !== profileDigest || receipt.data.observationDigest !== observationDigest) {
    throw new Error("EXECUTION_TOKEN_FIT_PERSIST_RECEIPT_INVALID");
  }
  return receipt.data;
}
