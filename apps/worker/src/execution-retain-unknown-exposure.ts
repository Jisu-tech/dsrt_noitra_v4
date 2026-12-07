import type { Pool } from "pg";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const RetainedUnknownExposureReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  settlement: z.literal("pending"),
  settlementKind: z.literal("provider_exposure_pending_reconciliation"),
  allocationCount: z.number().int().min(1).max(256),
  evidenceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  replayed: z.boolean(),
});

/** Keep all child quota held after a consumed send permit until authoritative reconciliation. */
export async function retainUnknownExecutionAttemptExposureV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || claim.data.executionKind !== "model"
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success) {
    throw new Error("UNKNOWN_EXPOSURE_RETENTION_INPUT_INVALID");
  }
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.retain_unknown_execution_attempt_exposure_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid) as receipt",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, input.attemptId],
  );
  const receipt = RetainedUnknownExposureReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.attemptId !== input.attemptId) {
    throw new Error("UNKNOWN_EXPOSURE_RETENTION_RECEIPT_INVALID");
  }
  return receipt.data;
}
