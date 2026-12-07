import { Buffer } from "node:buffer";
import { canonicalJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1 } from "@noitra/contracts/v1";
import type { ExecutionProviderObservationMetadata } from "@noitra/contracts/v1";
import {
  sealExecutionProviderObservationMetadataV1,
  verifyExecutionProviderObservationMetadataV1,
} from "@noitra/execution";
import type { ExecutionProviderObservation } from "@noitra/contracts/v1";
import { z } from "zod";

const ReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  lastSequence: z.number().int().positive(),
  acceptedCount: z.number().int().min(0).max(32),
  replayed: z.boolean(),
});
const ProgressReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  executionJobId: z.uuid(),
  phase: z.enum(["provider_opened", "output_progress"]),
  eventSequence: z.string().regex(/^[1-9][0-9]{0,18}$/).nullable(),
  replayed: z.boolean(),
  published: z.boolean(),
}).superRefine((value, context) => {
  if (value.published !== (value.eventSequence !== null)
    || (value.phase === "provider_opened" && !value.published)
    || (value.replayed && !value.published)) {
    context.addIssue({ code: "custom", path: ["published"], message: "Progress receipt publication state is inconsistent." });
  }
});

export type ExecutionObservationQueryV1 = (sql: string, values: readonly unknown[]) => Promise<{ rows: Array<{ receipt?: unknown }> }>;

/** Buffers content-free observation receipts and persists them in bounded, idempotent batches. */
export function createExecutionAttemptObservationWriterV1(input: {
  query: ExecutionObservationQueryV1;
  workerId: string;
  claim: unknown;
  attemptId: string;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success
    || !claim.success || claim.data.executionKind !== "model") throw new Error("EXECUTION_OBSERVATION_SCOPE_INVALID");
  const verifiedClaim = claim.data;

  const batch: Array<{ receipt: ExecutionProviderObservationMetadata; canonicalBodyBase64: string }> = [];
  let busy = false;
  let lastSequence = 0;

  async function flush(): Promise<void> {
    if (batch.length === 0) return;
    if (busy) throw new Error("EXECUTION_OBSERVATION_FLUSH_BUSY");
    busy = true;
    const items = [...batch];
    try {
      const result = await input.query(
        "select private.append_execution_attempt_observations($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::jsonb) as receipt",
        [input.workerId, verifiedClaim.workspaceId, verifiedClaim.executionJobId, verifiedClaim.leaseFence,
          input.attemptId, JSON.stringify(items)],
      );
      const receipt = ReceiptV1.safeParse(result.rows[0]?.receipt);
      const expectedLast = items[items.length - 1]!.receipt.sequence;
      const countValid = receipt.success && ((receipt.data.acceptedCount === 0 && receipt.data.replayed)
        || (receipt.data.acceptedCount > 0 && !receipt.data.replayed));
      if (!receipt.success || receipt.data.schemaVersion !== 1 || receipt.data.attemptId !== input.attemptId
        || receipt.data.lastSequence !== expectedLast || !countValid) {
        throw new Error("EXECUTION_OBSERVATION_RECEIPT_INVALID");
      }
      batch.splice(0, items.length);
      lastSequence = expectedLast;
      if (items.some(({ receipt: item }) => item.frame.kind === "opened")) {
        try {
          const progressResult = await input.query(
            "select private.append_execution_node_progress($1::uuid,$2::uuid,$3::uuid,$4::bigint,'provider_opened') as receipt",
            [input.workerId, verifiedClaim.workspaceId, verifiedClaim.executionJobId, verifiedClaim.leaseFence],
          );
          const progress = ProgressReceiptV1.safeParse(progressResult.rows[0]?.receipt);
          if (!progress.success || progress.data.executionJobId !== verifiedClaim.executionJobId
            || progress.data.phase !== "provider_opened") {
            throw new Error("EXECUTION_PROGRESS_EVENT_RECEIPT_INVALID");
          }
        } catch (error) {
          const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
            ? error.message : "EXECUTION_PROGRESS_EVENT_WRITE_FAILED";
          console.error(JSON.stringify({ level: "error", event: "execution_progress_projection_failed",
            phase: "provider_opened", reasonCode }));
        }
      }
      if (items.some(({ receipt: item }) => item.frame.kind === "delta" && item.frame.textByteLength > 0)) {
        try {
          const progressResult = await input.query(
            "select private.append_execution_node_progress($1::uuid,$2::uuid,$3::uuid,$4::bigint,'output_progress') as receipt",
            [input.workerId, verifiedClaim.workspaceId, verifiedClaim.executionJobId, verifiedClaim.leaseFence],
          );
          const progress = ProgressReceiptV1.safeParse(progressResult.rows[0]?.receipt);
          if (!progress.success || progress.data.executionJobId !== verifiedClaim.executionJobId
            || progress.data.phase !== "output_progress") {
            throw new Error("EXECUTION_PROGRESS_EVENT_RECEIPT_INVALID");
          }
        } catch (error) {
          const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
            ? error.message : "EXECUTION_PROGRESS_EVENT_WRITE_FAILED";
          console.error(JSON.stringify({ level: "error", event: "execution_progress_projection_failed",
            phase: "output_progress", reasonCode }));
        }
      }
    } finally {
      busy = false;
    }
  }

  return {
    async append(observation: ExecutionProviderObservation): Promise<void> {
      if (busy) throw new Error("EXECUTION_OBSERVATION_FLUSH_BUSY");
      if (batch.length >= 32) await flush();
      const receipt = sealExecutionProviderObservationMetadataV1(observation);
      if (!receipt || verifyExecutionProviderObservationMetadataV1(receipt) === null
        || receipt.attemptId !== input.attemptId || receipt.sequence !== lastSequence + batch.length + 1) {
        throw new Error("EXECUTION_OBSERVATION_METADATA_INVALID");
      }
      const body = {
        schemaVersion: receipt.schemaVersion,
        attemptId: receipt.attemptId,
        sequence: receipt.sequence,
        observedAtUtc: receipt.observedAtUtc,
        frame: receipt.frame,
      };
      batch.push({ receipt, canonicalBodyBase64: Buffer.from(canonicalJson(body), "utf8").toString("base64") });
      if (batch.length === 32 || receipt.frame.kind === "opened"
        || receipt.frame.kind === "terminal" || receipt.frame.kind === "fault") await flush();
    },
    flush,
    get pendingCount() { return batch.length; },
  };
}
