import { Buffer } from "node:buffer";
import type { Pool } from "pg";
import { canonicalJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import { RouteCostEnvelopeV2, WorkByokBaselineCostEnvelopeV1 } from "@noitra/contracts/v2";
import { ExactProviderCostReceiptV1 } from "@noitra/evaluation";
import { verifyRouteCostEnvelopeV2, verifyWorkByokBaselineCostEnvelopeV1 } from "@noitra/execution";
import { z } from "zod";

const PersistedReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), attemptId: z.uuid(), receiptDigest: z.string().regex(/^[0-9a-f]{64}$/),
  recordedAtUtc: z.iso.datetime(), replayed: z.boolean(),
});

/** Persist an exact provider-reported cost fact under the active attempt fence; this never settles funds. */
export async function persistExecutionExactProviderCostReceiptV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
  receipt: unknown;
  costEnvelope: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const receipt = ExactProviderCostReceiptV1.safeParse(input.receipt);
  const routeEnvelope = RouteCostEnvelopeV2.safeParse(input.costEnvelope);
  const baselineEnvelope = WorkByokBaselineCostEnvelopeV1.safeParse(input.costEnvelope);
  const verifiedRoute = verifyRouteCostEnvelopeV2(input.costEnvelope);
  const verifiedBaseline = verifyWorkByokBaselineCostEnvelopeV1(input.costEnvelope);
  const envelope = verifiedRoute && routeEnvelope.success ? routeEnvelope.data
    : verifiedBaseline && baselineEnvelope.success ? baselineEnvelope.data : null;
  if (!claim.success || !receipt.success || !envelope || claim.data.executionKind !== "model"
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success
    || receipt.data.attemptId !== input.attemptId || receipt.data.costEnvelopeDigest !== envelope.digest) {
    throw new Error("EXECUTION_EXACT_PROVIDER_COST_PERSIST_INPUT_INVALID");
  }
  const { digest: _digest, ...receiptBody } = receipt.data;
  const { digest: _envelopeDigest, ...costEnvelopeBody } = envelope;
  const result = await input.pool.query<{ receipt?: unknown }>(
    "select private.persist_execution_exact_provider_cost_receipt_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::bytea,$8::jsonb,$9::bytea) as receipt",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, input.attemptId,
      JSON.stringify(receipt.data), Buffer.from(canonicalJson(receiptBody), "utf8"), JSON.stringify(envelope),
      Buffer.from(canonicalJson(costEnvelopeBody), "utf8")],
  );
  const persisted = PersistedReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!persisted.success || persisted.data.attemptId !== input.attemptId
    || persisted.data.receiptDigest !== receipt.data.digest) {
    throw new Error("EXECUTION_EXACT_PROVIDER_COST_PERSIST_RECEIPT_INVALID");
  }
  return persisted.data;
}
