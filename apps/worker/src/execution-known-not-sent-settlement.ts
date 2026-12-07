import type { Pool } from "pg";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const KnownNotSentSettlementReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  settlement: z.literal("settled"),
  settlementKind: z.literal("known_not_sent"),
  allocationCount: z.number().int().min(1).max(256),
  replayed: z.boolean(),
});

/** Return only a lease-fenced attempt proven not to have opened a provider stream. */
export async function settleKnownNotSentExecutionAttemptV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || claim.data.executionKind !== "model"
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success) {
    throw new Error("KNOWN_NOT_SENT_SETTLEMENT_INPUT_INVALID");
  }
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.settle_known_not_sent_execution_attempt_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid) as receipt",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, input.attemptId],
  );
  const receipt = KnownNotSentSettlementReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.attemptId !== input.attemptId) {
    throw new Error("KNOWN_NOT_SENT_SETTLEMENT_RECEIPT_INVALID");
  }
  return receipt.data;
}
