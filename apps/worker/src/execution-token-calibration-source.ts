import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import type { Pool } from "pg";
import { canonicalJson, digestJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import {
  ProviderTokenUsageObservationV1,
  TokenCounterProfileV1,
  TokenFitCalibrationPolicyV1,
} from "@noitra/planning";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const ObservationEnvelopeV1 = z.strictObject({
  observationId: z.uuid(),
  observationBody: z.unknown(),
  observationDigest: Digest,
});
const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  executionJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  profileBody: z.unknown(),
  profileDigest: Digest,
  policyBody: z.unknown(),
  policyDigest: Digest,
  policyCanonicalBodyDigest: Digest,
  sampleCount: z.number().int().min(0).max(20_000),
  observations: z.array(ObservationEnvelopeV1).max(20_000),
});

/**
 * Read content-free, exact-profile calibration only under the current model
 * execution lease. This source can veto an attempt; it never grants a send.
 */
export async function readExecutionTokenFitCalibrationSourceV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  profile: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const profile = TokenCounterProfileV1.safeParse(input.profile);
  if (!claim.success || claim.data.executionKind !== "model"
    || !z.uuid().safeParse(input.workerId).success || !profile.success) {
    throw new Error("EXECUTION_TOKEN_FIT_SOURCE_REQUEST_INVALID");
  }
  const profileDigest = digestJson(profile.data);
  const canonicalProfile = canonicalJson(profile.data);
  const job = claim.data;
  const result = await input.pool.query<{ source?: unknown }>(
    "select private.read_execution_token_fit_calibration_v2($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::jsonb,$6::bytea,$7::text) as source",
    [input.workerId, job.workspaceId, job.executionJobId, job.leaseFence,
      canonicalProfile, Buffer.from(canonicalProfile, "utf8"), profileDigest],
  );
  const source = SourceV1.safeParse(result.rows[0]?.source);
  if (!source.success) throw new Error("EXECUTION_TOKEN_FIT_SOURCE_RESPONSE_INVALID");
  const value = source.data;
  const returnedProfile = TokenCounterProfileV1.safeParse(value.profileBody);
  const policy = TokenFitCalibrationPolicyV1.safeParse(value.policyBody);
  if (!returnedProfile.success || !policy.success
    || value.workerId !== input.workerId || value.workspaceId !== job.workspaceId
    || value.executionJobId !== job.executionJobId || value.leaseFence !== job.leaseFence
    || value.profileDigest !== profileDigest || digestJson(returnedProfile.data) !== profileDigest
    || canonicalJson(returnedProfile.data) !== canonicalJson(profile.data)
    || policy.data.digest !== value.policyDigest
    || createHash("sha256").update(canonicalJson(policy.data), "utf8").digest("hex") !== value.policyCanonicalBodyDigest
    || value.sampleCount !== value.observations.length) {
    throw new Error("EXECUTION_TOKEN_FIT_SOURCE_SCOPE_MISMATCH");
  }

  const observations = value.observations.map((entry) => {
    const observation = ProviderTokenUsageObservationV1.safeParse(entry.observationBody);
    if (!observation.success || observation.data.observationId !== entry.observationId
      || observation.data.profileDigest !== profileDigest
      || observation.data.modalityProfileDigest !== returnedProfile.data.modalityProfileDigest
      || digestJson(observation.data) !== entry.observationDigest) {
      throw new Error("EXECUTION_TOKEN_FIT_SOURCE_SAMPLE_INVALID");
    }
    return observation.data;
  });
  if (new Set(observations.map((item) => item.observationId)).size !== observations.length
    || observations.some((item, index) => index > 0
      && Date.parse(observations[index - 1]!.observedAtUtc) < Date.parse(item.observedAtUtc))) {
    throw new Error("EXECUTION_TOKEN_FIT_SOURCE_SAMPLE_ORDER_INVALID");
  }
  return {
    schemaVersion: 2 as const,
    profile: returnedProfile.data,
    profileDigest,
    policy: policy.data,
    policyDigest: value.policyDigest,
    observations,
  };
}
