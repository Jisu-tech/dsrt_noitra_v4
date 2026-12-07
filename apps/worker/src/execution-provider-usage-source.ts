import type { Pool } from "pg";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import { ExecutionProviderObservationMetadataV1 } from "@noitra/contracts/v1";
import { deriveProviderInputTokenUsageFromMetadataV1, deriveProviderMeteredUsageFromMetadataV1, verifyExecutionRequestProofV1 } from "@noitra/execution";
import { observedExecutionModelMatchesRequestV1 } from "./execution-token-calibration-observation.js";
import { z } from "zod";

const SourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  executionJobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  attemptId: z.uuid(),
  attemptOrdinal: z.number().int().min(1).max(5),
  requestProofBody: z.unknown(),
  requestProofDigest: z.string().regex(/^[0-9a-f]{64}$/),
  observationCount: z.number().int().min(3).max(20_000),
  observations: z.array(ExecutionProviderObservationMetadataV1).min(3).max(20_000),
});

/** Content-free provider usage read returned only by the matching fenced SQL RPC. */
export async function readExecutionProviderUsageSourceV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || claim.data.executionKind !== "model"
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success) {
    throw new Error("EXECUTION_USAGE_SOURCE_REQUEST_INVALID");
  }
  const job = claim.data;
  const result = await input.pool.query<{ source?: unknown }>(
    "select private.read_execution_provider_usage_source($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid) as source",
    [input.workerId, job.workspaceId, job.executionJobId, job.leaseFence, input.attemptId],
  );
  const source = SourceV1.safeParse(result.rows[0]?.source);
  if (!source.success) throw new Error("EXECUTION_USAGE_SOURCE_RESPONSE_INVALID");
  const value = source.data;
  const proof = verifyExecutionRequestProofV1({ ...asRecord(value.requestProofBody), digest: value.requestProofDigest });
  if (value.workerId !== input.workerId || value.workspaceId !== job.workspaceId
    || value.executionJobId !== job.executionJobId || value.leaseFence !== job.leaseFence
    || value.attemptId !== input.attemptId || value.attemptOrdinal !== job.attempt
    || value.observationCount !== value.observations.length
    || !proof || proof.attemptId !== value.attemptId || proof.workspaceId !== job.workspaceId
    || proof.runId !== job.runId || proof.laneId !== job.laneId || proof.nodeId !== job.nodeId
    || proof.bindingGeneration !== job.stageGeneration || proof.attemptOrdinal !== value.attemptOrdinal) {
    throw new Error("EXECUTION_USAGE_SOURCE_SCOPE_MISMATCH");
  }
  const usage = deriveProviderInputTokenUsageFromMetadataV1(value.observations);
  const meteredUsage = deriveProviderMeteredUsageFromMetadataV1(value.observations);
  if (!usage || usage.attemptId !== value.attemptId || !meteredUsage || meteredUsage.attemptId !== value.attemptId) {
    throw new Error("EXECUTION_USAGE_SOURCE_INVALID");
  }
  return {
    schemaVersion: 1 as const,
    requestProof: proof,
    usage,
    meteredUsage,
    observations: value.observations,
    observedModelMatchesRequest: observedExecutionModelMatchesRequestV1({
      requestedModelId: proof.requestedModelId,
      observations: value.observations,
    }),
    observationCount: value.observationCount,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("EXECUTION_USAGE_SOURCE_PROOF_INVALID");
  return value as Record<string, unknown>;
}
