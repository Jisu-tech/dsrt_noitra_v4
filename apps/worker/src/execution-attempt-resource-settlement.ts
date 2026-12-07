import type { Pool } from "pg";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const AttemptResourceSettlementV1 = z.discriminatedUnion("status", [
  z.object({
    schemaVersion: z.literal(1), status: z.literal("settled"), attemptId: z.uuid(),
    settlementKind: z.literal("byok_internal_resource_usage"),
    settlementDigest: z.string().regex(/^[0-9a-f]{64}$/), replayed: z.boolean(),
  }).passthrough(),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("pending"), attemptId: z.uuid(),
    reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  }),
]);

/** Ask PostgreSQL to settle a finished BYOK attempt from persisted provider evidence. */
export async function settleByokExecutionAttemptResourcesV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || claim.data.executionKind !== "model"
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success) {
    throw new Error("BYOK_RESOURCE_SETTLEMENT_INPUT_INVALID");
  }
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.settle_byok_execution_attempt_resources_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid) as receipt",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, input.attemptId],
  );
  const receipt = AttemptResourceSettlementV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.attemptId !== input.attemptId) {
    throw new Error("BYOK_RESOURCE_SETTLEMENT_RECEIPT_INVALID");
  }
  return receipt.data;
}
