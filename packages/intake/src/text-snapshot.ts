import { z } from "zod";
import { SealedIntakeBodyV1, type SealedIntakeBodyV1 as SealedBody, type SealedIntakeV1 as SealedIntake } from "@noitra/contracts/v1";
import { capturePromptSourceV1, normalizeTextAttachmentV1, sealIntakeV1, type PromptSourceV1 } from "./core.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const SafeRevision = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const AttachmentInput = z.strictObject({
  position: z.number().int().min(0).max(3),
  handleId: z.uuid(),
  versionId: z.uuid(),
  representationId: z.uuid(),
  accessEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  declaredMediaType: z.enum(["text/plain", "text/markdown"]),
  detectedMediaType: z.enum(["text/plain", "text/markdown"]),
  classifierRevision: SafeRevision,
  classifiedOriginalDigestSha256: Digest,
  originalDigestSha256: Digest,
  originalByteLength: z.number().int().min(1).max(8 * 1024 * 1024),
  originalBytes: z.custom<Uint8Array>((value) => value instanceof Uint8Array),
});

export const TextIntakeSnapshotRequestV1 = z.strictObject({
  originalText: z.string(),
  intakePolicyRevision: SafeRevision,
  attachments: z.array(AttachmentInput).max(4),
});

export type MaterializedTextRepresentationV1 = {
  id: string;
  originalDigestSha256: string;
  originalByteLength: number;
  mediaType: "text/plain" | "text/markdown";
  bytes: Uint8Array;
  digestSha256: string;
  byteLength: number;
  lineStartOffsets: Uint32Array;
  normalizerRevision: string;
  classifierRevision: string;
};

export type TextIntakeSnapshotResultV1 =
  | { ok: true; intake: SealedIntake; promptSource: PromptSourceV1; representations: MaterializedTextRepresentationV1[] }
  | {
      ok: false;
      reason: "INPUT_INVALID" | "PROMPT_INVALID" | "ATTACHMENT_LIMIT" | "POSITION_INVALID"
        | "MEDIA_TYPE_MISMATCH" | "CLASSIFICATION_DIGEST_MISMATCH" | "SOURCE_DIGEST_MISMATCH"
        | "SOURCE_LENGTH_MISMATCH" | "NORMALIZATION_FAILED" | "SNAPSHOT_INVALID";
      normalizationReason?: string;
    };

/**
 * Materialize the deterministic text-only intake slice from worker-classified source bytes.
 * This function verifies classification-to-bytes digest linkage but does not itself inspect file magic
 * or establish who performed classification. Call only after a trusted isolated worker has classified
 * the object. PDF, office, image and audio processing intentionally require separate qualified pipelines.
 */
export function materializeTextIntakeSnapshotV1(inputValue: unknown): TextIntakeSnapshotResultV1 {
  const request = TextIntakeSnapshotRequestV1.safeParse(inputValue);
  if (!request.success) {
    const tooMany = typeof inputValue === "object" && inputValue !== null
      && "attachments" in inputValue && Array.isArray(inputValue.attachments) && inputValue.attachments.length > 4;
    return { ok: false, reason: tooMany ? "ATTACHMENT_LIMIT" : "INPUT_INVALID" };
  }
  const input = request.data;
  const prompt = capturePromptSourceV1(input.originalText);
  if (!prompt.ok) return { ok: false, reason: "PROMPT_INVALID" };
  if (input.attachments.some((attachment, index) => attachment.position !== index)) {
    return { ok: false, reason: "POSITION_INVALID" };
  }

  const representations: MaterializedTextRepresentationV1[] = [];
  const attachments: SealedBody["attachments"] = [];
  for (const attachment of input.attachments) {
    if (attachment.detectedMediaType !== attachment.declaredMediaType) {
      return { ok: false, reason: "MEDIA_TYPE_MISMATCH" };
    }
    if (attachment.classifiedOriginalDigestSha256 !== attachment.originalDigestSha256) {
      return { ok: false, reason: "CLASSIFICATION_DIGEST_MISMATCH" };
    }
    const normalized = normalizeTextAttachmentV1({ bytes: attachment.originalBytes, mediaType: attachment.detectedMediaType });
    if (!normalized.ok) return { ok: false, reason: "NORMALIZATION_FAILED", normalizationReason: normalized.reason };
    if (normalized.value.originalDigestSha256 !== attachment.originalDigestSha256) {
      return { ok: false, reason: "SOURCE_DIGEST_MISMATCH" };
    }
    if (normalized.value.originalByteLength !== attachment.originalByteLength) return { ok: false, reason: "SOURCE_LENGTH_MISMATCH" };
    const representation = normalized.value;
    representations.push({
      id: attachment.representationId,
      originalDigestSha256: representation.originalDigestSha256,
      originalByteLength: representation.originalByteLength,
      mediaType: representation.mediaType,
      bytes: representation.bytes,
      digestSha256: representation.digestSha256,
      byteLength: representation.byteLength,
      lineStartOffsets: representation.lineStartOffsets,
      normalizerRevision: representation.normalizerRevision,
      classifierRevision: attachment.classifierRevision,
    });
    attachments.push({
      position: attachment.position,
      handleId: attachment.handleId,
      versionId: attachment.versionId,
      accessEpoch: attachment.accessEpoch,
      originalDigestSha256: representation.originalDigestSha256,
      detectedMediaType: attachment.detectedMediaType,
      representations: [{
        id: attachment.representationId,
        kind: "text",
        digestSha256: representation.digestSha256,
        byteLength: representation.byteLength,
        normalizerRevision: representation.normalizerRevision,
        locatorKind: "line",
      }],
    });
  }

  const bodyValue = {
    schemaVersion: 1 as const,
    originalText: prompt.source.text,
    taskTextSource: { kind: "prompt" as const },
    attachments,
    intakePolicyRevision: input.intakePolicyRevision,
  };
  if (!SealedIntakeBodyV1.safeParse(bodyValue).success) return { ok: false, reason: "SNAPSHOT_INVALID" };
  const sealed = sealIntakeV1(bodyValue);
  if (!sealed.ok) return { ok: false, reason: "SNAPSHOT_INVALID" };
  return { ok: true, intake: sealed.intake, promptSource: prompt.source, representations };
}
