import { canonicalJson } from "@noitra/admission";
import { ContextJobClaimV1 } from "@noitra/contracts/v1";
import { prepareTaskContextWorkV1 } from "@noitra/context";
import { z } from "zod";
import type { Pool } from "pg";
import { validateContextJobPreparationV1 } from "./context-input.js";
import { publishContextAttachmentIndexV1, publishContextIndexV1 } from "./context-index-port.js";
import { readContextAttachmentTextV1 } from "./storage-broker.js";

const ContextPackPublishReceiptV1 = z.strictObject({
  runId: z.uuid(),
  laneId: z.uuid(),
  packId: z.uuid(),
  disposition: z.enum(["ready", "partial", "blocked", "needs_segmented_plan"]),
  status: z.enum(["running", "incomplete"]),
});
const CONTEXT_JOB_LEASE_SECONDS = 120;

type ContextFailureStage = "preparation" | "attachment" | "workload" | "scope" | "index" | "pack";

function postgresCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function postgresMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  return error.message;
}

async function failClaim(pool: Pool, workerId: string, claim: z.infer<typeof ContextJobClaimV1>, category: string): Promise<void> {
  await pool.query(
    "select private.fail_context_job($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::bigint,$6::text)",
    [workerId, claim.workspaceId, claim.runId, claim.jobId, claim.fence, category],
  );
}

function failureCategory(stage: ContextFailureStage): string {
  switch (stage) {
    case "preparation": return "CONTEXT_PREPARATION_REJECTED";
    case "attachment": return "CONTEXT_ATTACHMENT_READ_REJECTED";
    case "workload": return "CONTEXT_WORKLOAD_REJECTED";
    case "scope": return "CONTEXT_SCOPE_REJECTED";
    case "index": return "CONTEXT_INDEX_REJECTED";
    case "pack": return "CONTEXT_PACK_REJECTED";
  }
}

/** Process at most one lease-fenced task-text context job and publish its immutable pack. */
export async function processOneContextOrchestrationJob(pool: Pool, workerId: string): Promise<boolean> {
  const claimResult = await pool.query<{ job: unknown }>(
    "select private.claim_context_job($1::uuid,$2::integer) as job",
    [workerId, CONTEXT_JOB_LEASE_SECONDS],
  );
  const rawClaim = claimResult.rows[0]?.job;
  if (rawClaim === null || rawClaim === undefined) return false;
  const parsedClaim = ContextJobClaimV1.safeParse(rawClaim);
  if (!parsedClaim.success) throw new Error("CONTEXT_CLAIM_INVALID");
  const claim = parsedClaim.data;
  let stage: ContextFailureStage = "preparation";

  try {
    const preparationResult = await pool.query<{ preparation: unknown }>(
      "select private.prepare_context_job($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint) as preparation",
      [workerId, claim.workspaceId, claim.runId, claim.laneId, claim.jobId, claim.fence],
    );
    const validated = validateContextJobPreparationV1(claim, preparationResult.rows[0]?.preparation);
    if (!validated.ok) {
      await failClaim(pool, workerId, claim, failureCategory(stage));
      console.error(JSON.stringify({ level: "error", event: "context_job_rejected", runId: claim.runId, reason: validated.reason }));
      return true;
    }

    stage = "attachment";
    const materializedAttachments = [];
    for (const sourceClaim of validated.preparation.attachmentSources) {
      const read = await readContextAttachmentTextV1({ pool, workerId, claim, sourceClaim });
      if (!read.ok) {
        await failClaim(pool, workerId, claim, failureCategory(stage));
        console.error(JSON.stringify({ level: "error", event: "context_job_rejected", runId: claim.runId,
          stage, reason: read.reason }));
        return true;
      }
      materializedAttachments.push({
        position: read.position,
        sourceVersionId: read.sourceVersionId,
        representationId: read.representationId,
        sha256: read.sha256,
        byteLength: read.byteLength,
        text: read.text,
      });
    }

    stage = "workload";
    const workload = prepareTaskContextWorkV1(validated.preparation, materializedAttachments);
    if (!workload.ok) {
      await failClaim(pool, workerId, claim, failureCategory(stage));
      console.error(JSON.stringify({ level: "error", event: "context_job_rejected", runId: claim.runId,
        stage: workload.stage, reason: workload.reason }));
      return true;
    }

    stage = "scope";
    const scopeBodyBytes = Buffer.from(canonicalJson(workload.scope.body), "utf8");
    const scopeResult = await pool.query<{ scope_id: unknown }>(
      "select private.freeze_context_scope($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::jsonb,$8::bytea) as scope_id",
      [workerId, claim.workspaceId, claim.runId, claim.laneId, claim.jobId, claim.fence, workload.scope, scopeBodyBytes],
    );
    if (!z.uuid().safeParse(scopeResult.rows[0]?.scope_id).success) throw new Error("CONTEXT_SCOPE_RECEIPT_INVALID");

    stage = "index";
    const taskChunks = workload.chunks.filter((chunk) => chunk.sourceVersionId === claim.runId);
    const indexClient = await pool.connect();
    let indexTransactionOpen = false;
    let indexFailureReason: string | null = null;
    let indexResult: Awaited<ReturnType<typeof publishContextIndexV1>> | null = null;
    let publishedChunkCount = 0;
    try {
      await indexClient.query("begin");
      indexTransactionOpen = true;
      indexResult = await publishContextIndexV1(indexClient, workerId, claim, taskChunks);
      if (!indexResult.ok) indexFailureReason = indexResult.reason;
      else publishedChunkCount = indexResult.receipt.chunkCount;
      for (const sourceClaim of validated.preparation.attachmentSources) {
        if (indexFailureReason) break;
        const materialized = materializedAttachments.find((item) => item.position === sourceClaim.position);
        const attachmentChunks = workload.chunks.filter((chunk) => chunk.sourceVersionId === sourceClaim.source.versionId);
        if (!materialized || attachmentChunks.length === 0) {
          indexFailureReason = "CONTEXT_ATTACHMENT_CHUNKS_MISSING";
          break;
        }
        const attachmentIndex = await publishContextAttachmentIndexV1(
          indexClient, workerId, claim, sourceClaim, materialized.text, attachmentChunks,
        );
        if (!attachmentIndex.ok) indexFailureReason = attachmentIndex.reason;
        else publishedChunkCount += attachmentIndex.receipt.chunkCount;
      }
      if (indexFailureReason) {
        await indexClient.query("rollback");
        indexTransactionOpen = false;
      } else {
        await indexClient.query("commit");
        indexTransactionOpen = false;
      }
    } catch (error) {
      if (indexTransactionOpen) {
        try { await indexClient.query("rollback"); } catch { /* Preserve the original index failure. */ }
        indexTransactionOpen = false;
      }
      throw error;
    } finally {
      indexClient.release();
    }
    if (indexFailureReason) {
      await failClaim(pool, workerId, claim, failureCategory(stage));
      console.error(JSON.stringify({ level: "error", event: "context_job_rejected", runId: claim.runId, reason: indexFailureReason }));
      return true;
    }
    if (!indexResult?.ok) throw new Error("CONTEXT_INDEX_RECEIPT_MISSING");

    stage = "pack";
    const packBodyBytes = Buffer.from(canonicalJson(workload.pack.body), "utf8");
    const reasonCategory = workload.pack.body.disposition === "blocked" ? "CONTEXT_EVIDENCE_INSUFFICIENT" : null;
    const packResult = await pool.query<{ pack: unknown }>(
      "select private.publish_context_pack($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::jsonb,$8::bytea,$9::text) as pack",
      [workerId, claim.workspaceId, claim.runId, claim.laneId, claim.jobId, claim.fence,
        workload.pack, packBodyBytes, reasonCategory],
    );
    const receipt = ContextPackPublishReceiptV1.safeParse(packResult.rows[0]?.pack);
    if (!receipt.success || receipt.data.runId !== claim.runId || receipt.data.laneId !== claim.laneId
      || receipt.data.disposition !== workload.pack.body.disposition) {
      throw new Error("CONTEXT_PACK_RECEIPT_INVALID");
    }
    console.info(JSON.stringify({ level: "info", event: "context_pack_published", runId: claim.runId,
      laneId: claim.laneId, packId: receipt.data.packId, disposition: receipt.data.disposition,
      chunkCount: publishedChunkCount, indexReused: indexResult.receipt.reused,
      queryVariantCount: workload.plan.body.queries.length, gapQueryCount: workload.gapQueryObjectiveIds.length,
      overSoftDeadline: workload.overSoftDeadline }));
    return true;
  } catch (error) {
    const message = postgresMessage(error);
    if (message === "LEASE_LOST") {
      console.info(JSON.stringify({ level: "info", event: "context_lease_lost", runId: claim.runId, stage }));
      return true;
    }
    if (postgresCode(error) !== "P0001") throw error;
    await failClaim(pool, workerId, claim, failureCategory(stage));
    console.error(JSON.stringify({ level: "error", event: "context_job_failed", runId: claim.runId, stage,
      databaseReason: message?.replace(/[^A-Z0-9_:-]/gi, "_").slice(0, 80) ?? "DATABASE_REJECTION" }));
    return true;
  }
}
