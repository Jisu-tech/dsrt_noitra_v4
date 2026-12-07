import { canonicalJson, digestJson } from "@noitra/admission";
import { ContextAttachmentSourceClaimV1, ContextIndexPublishReceiptV1, ContextJobClaimV1 } from "@noitra/contracts/v1";
import { TextChunkV1, type TextChunkV1 as TextChunk } from "@noitra/context";
import { z } from "zod";
import type { Pool } from "pg";

const RpcResultV1 = z.strictObject({ value: z.unknown() });

export type ContextIndexPublishResultV1 =
  | { ok: true; receipt: z.infer<typeof ContextIndexPublishReceiptV1> }
  | { ok: false; reason: "CLAIM_INVALID" | "CHUNKS_INVALID" | "CHUNK_SOURCE_MISMATCH" | "PAYLOAD_TOO_LARGE" | "RPC_RESPONSE_INVALID" };

/** Publishes a deterministic task-text index using the worker-only, lease-fenced database command. */
export async function publishContextIndexV1(
  pool: Pick<Pool, "query">,
  workerId: string,
  claimValue: unknown,
  chunksValue: unknown,
): Promise<ContextIndexPublishResultV1> {
  const claimResult = ContextJobClaimV1.safeParse(claimValue);
  if (!claimResult.success || !z.uuid().safeParse(workerId).success) {
    return { ok: false, reason: "CLAIM_INVALID" };
  }
  if (!Array.isArray(chunksValue) || chunksValue.length < 1 || chunksValue.length > 512) {
    return { ok: false, reason: "CHUNKS_INVALID" };
  }
  const chunks: TextChunk[] = [];
  for (const value of chunksValue) {
    const parsed = TextChunkV1.safeParse(value);
    if (!parsed.success) return { ok: false, reason: "CHUNKS_INVALID" };
    if (parsed.data.sourceId !== claimResult.data.runId || parsed.data.sourceVersionId !== claimResult.data.runId) {
      return { ok: false, reason: "CHUNK_SOURCE_MISMATCH" };
    }
    chunks.push(parsed.data);
  }

  const canonical = Buffer.from(canonicalJson(chunks), "utf8");
  if (canonical.byteLength < 1 || canonical.byteLength > 512 * 1024) {
    return { ok: false, reason: "PAYLOAD_TOO_LARGE" };
  }
  const claim = claimResult.data;
  const response = await pool.query<{ value: unknown }>(
    "select private.publish_context_index($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::jsonb,$8::bytea,$9::text) as value",
    [workerId, claim.workspaceId, claim.runId, claim.laneId, claim.jobId, claim.fence,
      chunks, canonical, digestJson(chunks)],
  );
  const wrapped = RpcResultV1.safeParse({ value: response.rows[0]?.value });
  if (!wrapped.success) return { ok: false, reason: "RPC_RESPONSE_INVALID" };
  const receipt = ContextIndexPublishReceiptV1.safeParse(wrapped.data.value);
  if (!receipt.success || receipt.data.chunkCount !== chunks.length || receipt.data.buildDigest !== digestJson(chunks)) {
    return { ok: false, reason: "RPC_RESPONSE_INVALID" };
  }
  return { ok: true, receipt: receipt.data };
}

/** Publishes one fully materialized attachment representation into its own run/position index revision. */
export async function publishContextAttachmentIndexV1(
  pool: Pick<Pool, "query">,
  workerId: string,
  claimValue: unknown,
  sourceClaimValue: unknown,
  sourceTextValue: unknown,
  chunksValue: unknown,
): Promise<ContextIndexPublishResultV1> {
  const claimResult = ContextJobClaimV1.safeParse(claimValue);
  const sourceClaim = ContextAttachmentSourceClaimV1.safeParse(sourceClaimValue);
  if (!claimResult.success || !z.uuid().safeParse(workerId).success || !sourceClaim.success
    || sourceClaim.data.workspaceId !== claimResult.data.workspaceId) return { ok: false, reason: "CLAIM_INVALID" };
  if (typeof sourceTextValue !== "string" || !Array.isArray(chunksValue)
    || chunksValue.length < 1 || chunksValue.length > 512) return { ok: false, reason: "CHUNKS_INVALID" };

  const chunks: TextChunk[] = [];
  for (const value of chunksValue) {
    const parsed = TextChunkV1.safeParse(value);
    if (!parsed.success || parsed.data.sourceId !== sourceClaim.data.source.sourceId
      || parsed.data.sourceVersionId !== sourceClaim.data.source.versionId
      || parsed.data.representationId !== sourceClaim.data.source.representationId
      || parsed.data.representationDigest !== sourceClaim.data.expectedSha256
      || parsed.data.accessEpoch !== sourceClaim.data.source.accessEpoch) {
      return { ok: false, reason: "CHUNK_SOURCE_MISMATCH" };
    }
    chunks.push(parsed.data);
  }

  const canonical = Buffer.from(canonicalJson(chunks), "utf8");
  const sourceBytes = Buffer.from(sourceTextValue, "utf8");
  if (canonical.byteLength < 1 || canonical.byteLength > 512 * 1024
    || sourceBytes.byteLength !== sourceClaim.data.expectedByteLength
    || sourceBytes.byteLength > 256 * 1024) return { ok: false, reason: "PAYLOAD_TOO_LARGE" };

  const claim = claimResult.data;
  const response = await pool.query<{ value: unknown }>(
    "select private.publish_context_attachment_index($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::integer,$8::jsonb,$9::text,$10::jsonb,$11::bytea,$12::text) as value",
    [workerId, claim.workspaceId, claim.runId, claim.laneId, claim.jobId, claim.fence,
      sourceClaim.data.position, sourceClaim.data, sourceTextValue, chunks, canonical, digestJson(chunks)],
  );
  const wrapped = RpcResultV1.safeParse({ value: response.rows[0]?.value });
  if (!wrapped.success) return { ok: false, reason: "RPC_RESPONSE_INVALID" };
  const receipt = ContextIndexPublishReceiptV1.safeParse(wrapped.data.value);
  if (!receipt.success || receipt.data.chunkCount !== chunks.length || receipt.data.buildDigest !== digestJson(chunks)) {
    return { ok: false, reason: "RPC_RESPONSE_INVALID" };
  }
  return { ok: true, receipt: receipt.data };
}
