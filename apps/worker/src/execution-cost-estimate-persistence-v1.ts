import { Buffer } from "node:buffer";
import type { Pool } from "pg";
import { canonicalJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import { verifyProviderUsageRouteCostEstimateV1 } from "@noitra/evaluation";
import { z } from "zod";

const ReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), attemptId: z.uuid(), estimateDigest: z.string().regex(/^[0-9a-f]{64}$/),
  recordedAtUtc: z.iso.datetime(), replayed: z.boolean(),
});

/** Persist one verified estimate under its active attempt lease; this never settles funds. */
export async function persistExecutionUsageCostEstimateV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
  estimate: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const estimate = verifyProviderUsageRouteCostEstimateV1(input.estimate);
  if (!claim.success || !estimate || claim.data.executionKind !== "model"
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success
    || estimate.attemptId !== input.attemptId) {
    throw new Error("EXECUTION_COST_ESTIMATE_PERSIST_INPUT_INVALID");
  }
  const { digest: _digest, ...body } = estimate;
  const canonicalBody = Buffer.from(canonicalJson(body), "utf8");
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.persist_execution_usage_cost_estimate_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::bytea) as receipt",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence,
      input.attemptId, JSON.stringify(estimate), canonicalBody],
  );
  const receipt = ReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.attemptId !== input.attemptId
    || receipt.data.estimateDigest !== estimate.digest) {
    throw new Error("EXECUTION_COST_ESTIMATE_PERSIST_RECEIPT_INVALID");
  }
  return receipt.data;
}
