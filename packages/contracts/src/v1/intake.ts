import { z } from "zod";

const Id = z.uuid();
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const AccessEpoch = z.string().refine((value) => /^[1-9][0-9]{0,18}$/.test(value)
  && BigInt(value) <= 9_223_372_036_854_775_807n, "Access epoch must be a positive PostgreSQL bigint encoded as decimal text.");
const SafeRevision = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
export const MAX_AGGREGATE_TASK_TEXT_BYTES_V1 = 512 * 1024;
function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}
const IntakeRepresentationV1 = z.strictObject({
  id: Id,
  kind: z.enum(["text", "raster", "transcript"]),
  digestSha256: Digest,
  byteLength: z.number().int().min(1).max(8 * 1024 * 1024),
  normalizerRevision: SafeRevision,
  locatorKind: z.enum(["line", "page_block", "paragraph_cell", "image", "transcript"]),
}).superRefine((representation, ctx) => {
  const limit = representation.kind === "text" ? 256 * 1024
    : representation.kind === "transcript" ? 16 * 1024
      : 8 * 1024 * 1024;
  if (representation.byteLength > limit) ctx.addIssue({ code: "custom", path: ["byteLength"], message: "Representation exceeds the configured limit for its kind." });
});

const IntakeAttachmentV1 = z.strictObject({
  position: z.number().int().min(0).max(3),
  handleId: Id,
  versionId: Id,
  accessEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  originalDigestSha256: Digest,
  detectedMediaType: z.string().min(1).max(128),
  representations: z.array(IntakeRepresentationV1).min(1).max(16),
});

/** Database-derived attachment metadata pinned to the active quote, never client-authored. */
export const QuoteIntakeSnapshotV1 = z.strictObject({
  schemaVersion: z.literal(1),
  quoteId: Id,
  intakePolicyRevision: SafeRevision.nullable(),
  attachments: z.array(IntakeAttachmentV1).max(4),
});

export const SealedIntakeBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  originalText: z.string()
    .refine((value) => !hasUnpairedSurrogate(value), "Prompt contains an unpaired UTF-16 surrogate.")
    .refine((value) => new TextEncoder().encode(value).byteLength <= 16 * 1024, "Prompt exceeds 16 KiB UTF-8."),
  taskTextSource: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("prompt") }),
    z.strictObject({ kind: z.literal("confirmed_transcript"), representationId: Id }),
  ]),
  attachments: z.array(IntakeAttachmentV1).max(4),
  intakePolicyRevision: SafeRevision,
}).superRefine((body, ctx) => {
  const promptPresent = body.originalText.trim().length > 0;
  const handles = new Set<string>();
  const versions = new Set<string>();
  const representations = new Map<string, { kind: "text" | "raster" | "transcript"; locatorKind: string }>();
  let aggregateTaskTextBytes = new TextEncoder().encode(body.originalText).byteLength;
  for (const [index, attachment] of body.attachments.entries()) {
    if (attachment.position !== index) ctx.addIssue({ code: "custom", path: ["attachments", index, "position"], message: "Attachment positions must be contiguous and preserve input order." });
    if (handles.has(attachment.handleId) || versions.has(attachment.versionId)) {
      ctx.addIssue({ code: "custom", path: ["attachments", index], message: "Attachment handles and versions must be unique within a snapshot." });
    }
    handles.add(attachment.handleId);
    versions.add(attachment.versionId);
    for (const [representationIndex, representation] of attachment.representations.entries()) {
      if (representations.has(representation.id)) {
        ctx.addIssue({ code: "custom", path: ["attachments", index, "representations", representationIndex, "id"], message: "Representation IDs must be unique within a snapshot." });
      }
      representations.set(representation.id, { kind: representation.kind, locatorKind: representation.locatorKind });
      if ((representation.kind === "text" && representation.locatorKind !== "line")
        || (representation.kind === "raster" && representation.locatorKind !== "image")
        || (representation.kind === "transcript" && representation.locatorKind !== "transcript")) {
        ctx.addIssue({ code: "custom", path: ["attachments", index, "representations", representationIndex], message: "Representation kind and locator kind must agree." });
      }
      if (representation.kind === "text" || representation.kind === "transcript") aggregateTaskTextBytes += representation.byteLength;
    }
    for (let representationIndex = 1; representationIndex < attachment.representations.length; representationIndex += 1) {
      const previous = attachment.representations[representationIndex - 1]!;
      const current = attachment.representations[representationIndex]!;
      if (previous.kind > current.kind || (previous.kind === current.kind && previous.id >= current.id)) {
        ctx.addIssue({ code: "custom", path: ["attachments", index, "representations", representationIndex], message: "Representations must be ordered by kind then ID." });
      }
    }
  }
  if (aggregateTaskTextBytes > MAX_AGGREGATE_TASK_TEXT_BYTES_V1) {
    ctx.addIssue({ code: "custom", path: ["attachments"], message: "The prompt and text/transcript attachments exceed the 512 KiB task context limit." });
  }
  if (body.taskTextSource.kind === "prompt") {
    if (!promptPresent) ctx.addIssue({ code: "custom", path: ["originalText"], message: "A nonblank prompt is required unless an eligible transcript supplies task text." });
  } else {
    const transcriptId = body.taskTextSource.representationId;
    const transcript = representations.get(transcriptId);
    const voiceAttachments = body.attachments.filter((attachment) => attachment.detectedMediaType.toLowerCase().startsWith("audio/"));
    const transcriptBelongsToVoice = voiceAttachments.length === 1
      && voiceAttachments[0]!.representations.some((representation) => representation.id === transcriptId);
    if (promptPresent || !transcript || transcript.kind !== "transcript" || !transcriptBelongsToVoice) {
      ctx.addIssue({ code: "custom", path: ["taskTextSource"], message: "A confirmed transcript must resolve to the only voice attachment in this snapshot." });
    }
  }
});

export const SealedIntakeV1 = z.strictObject({
  schemaVersion: z.literal(1),
  digest: Digest,
  body: SealedIntakeBodyV1,
});

export const IntakeErrorCodeV1 = z.enum([
  "INVALID_REQUEST", "UNSUPPORTED_MEDIA_TYPE", "NOT_FOUND", "ATTACHMENT_NOT_READY", "QUOTE_STALE", "UPLOAD_IN_PROGRESS", "IDEMPOTENCY_CONFLICT",
  "BODY_TOO_LARGE", "ATTACHMENT_LIMIT", "FILE_FORMAT_MISMATCH",
  "SCAN_REJECTED", "PARSE_REJECTED", "OCR_REQUIRED", "DOCUMENT_PARTIALLY_EXTRACTABLE", "INTAKE_UNAVAILABLE", "QUOTA_EXCEEDED",
  "UPLOAD_LENGTH_MISMATCH", "LEASE_LOST", "UPLOAD_ALREADY_COMMITTED", "STORAGE_UNAVAILABLE", "OBJECT_MISSING",
  "PAYLOAD_INTEGRITY_INVALID", "RATE_LIMITED",
]);

export const IntakeCreateRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  filename: z.string().min(1)
    .refine((value) => !hasUnpairedSurrogate(value), "Filename contains an unpaired UTF-16 surrogate.")
    .refine((value) => new TextEncoder().encode(value).byteLength <= 180)
    .refine((value) => !/[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value), "Filename contains path separators, control characters, or bidirectional formatting controls."),
  declaredMediaType: z.enum([
    "text/plain", "text/markdown", "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "image/png", "image/jpeg", "audio/wav", "audio/webm", "audio/mp4",
  ]),
  byteLength: z.number().int().min(1).max(8 * 1024 * 1024),
});

export const IntakeAttachmentStateV1 = z.enum([
  "created", "receiving", "stored", "scanning", "normalizing", "needs_confirmation",
  "ready", "expired", "rejected", "revoked", "purged",
]);

export const IntakeCreateResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attachmentId: Id,
  state: IntakeAttachmentStateV1,
  byteLength: z.number().int().min(1).max(8 * 1024 * 1024),
  uploadUrl: z.string().regex(/^\/api\/v1\/workspaces\/[0-9a-f-]{36}\/attachments\/[0-9a-f-]{36}\/content$/),
  expiresAt: z.iso.datetime(),
});

export const IntakeAttachmentStatusV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attachmentId: Id,
  state: IntakeAttachmentStateV1,
  accessEpoch: AccessEpoch,
  declaredByteLength: z.number().int().min(1).max(8 * 1024 * 1024),
  expiresAt: z.iso.datetime(),
  failureCode: z.enum([
    "SCAN_REJECTED", "INTAKE_PROCESSING_FAILED", "NORMALIZATION_SOURCE_INVALID", "NORMALIZATION_UTF8_INVALID",
    "NORMALIZATION_NUL_BYTE", "NORMALIZATION_DERIVED_EMPTY", "NORMALIZATION_DERIVED_TOO_LARGE",
  ]).nullable(),
  representation: z.strictObject({
    versionId: Id,
    representationId: Id,
    kind: z.literal("text"),
    digestSha256: z.string().regex(/^[0-9a-f]{64}$/),
    byteLength: z.number().int().min(1).max(256 * 1024),
    normalizerRevision: z.string().min(1).max(128),
  }).nullable(),
}).superRefine((value, ctx) => {
  if ((value.state === "ready") !== (value.representation !== null)) {
    ctx.addIssue({ code: "custom", path: ["representation"], message: "Only ready text attachments expose a representation." });
  }
  if ((value.state === "rejected" && value.failureCode === null)
      || (!['rejected', 'needs_confirmation'].includes(value.state) && value.failureCode !== null)) {
    ctx.addIssue({ code: "custom", path: ["failureCode"], message: "A failure code is required for rejection and allowed for failed confirmation." });
  }
});

export const IntakeAttachmentRemovalV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attachmentId: Id,
  state: z.literal("revoked"),
  accessEpoch: AccessEpoch,
  deletionQueued: z.boolean(),
});

export const IntakeUploadResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  state: z.literal("stored"),
  attachmentId: Id,
  versionId: Id.nullable(),
  replay: z.boolean(),
});

const ScanMediaType = z.enum([
  "text/plain", "text/markdown", "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/png", "image/jpeg", "audio/wav", "audio/webm", "audio/mp4",
]);
const LeaseFence = z.string().refine(
  (value) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
  "Lease fence must be a positive PostgreSQL bigint encoded as decimal text.",
);
const ScannerVersion = z.string().min(1).max(64).refine((value) => !/[\u0000-\u0020\u007f/]/u.test(value));

export const IntakeScanClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: Id,
  attachmentId: Id,
  jobId: Id,
  uploadAttemptId: Id,
  versionId: Id,
  workerId: Id,
  leaseFence: LeaseFence,
  objectKey: z.string().min(1).max(512),
  expectedSha256: Digest,
  expectedByteLength: z.number().int().min(1).max(8 * 1024 * 1024),
  declaredMediaType: ScanMediaType,
  intakePolicyRevision: SafeRevision,
  leaseUntilUtc: z.iso.datetime(),
}).refine((claim) => claim.objectKey === `${claim.workspaceId}/${claim.attachmentId}/${claim.uploadAttemptId}`,
  "Scan claim object key must match its database-issued workspace/attachment/attempt identity.");

/** Digest-bound malware scan evidence. Persistence and worker-role authorization are separate controls. */
export const IntakeScanReceiptBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: Id,
  attachmentId: Id,
  jobId: Id,
  uploadAttemptId: Id,
  versionId: Id,
  workerId: Id,
  leaseFence: LeaseFence,
  originalSha256: Digest,
  originalByteLength: z.number().int().min(1).max(8 * 1024 * 1024),
  detectedMediaType: ScanMediaType,
  scannerFamily: z.literal("clamav_instream"),
  scannerVersion: ScannerVersion,
  signatureDatabaseVersion: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  signatureDatabaseUpdatedAtUtc: z.iso.datetime(),
  verdict: z.enum(["clean", "infected"]),
  startedAtUtc: z.iso.datetime(),
  completedAtUtc: z.iso.datetime(),
  policyRevision: SafeRevision,
}).superRefine((receipt, ctx) => {
  const started = Date.parse(receipt.startedAtUtc);
  const completed = Date.parse(receipt.completedAtUtc);
  const signaturesUpdated = Date.parse(receipt.signatureDatabaseUpdatedAtUtc);
  if (completed < started) ctx.addIssue({ code: "custom", path: ["completedAtUtc"], message: "Scan completion must not precede its start." });
  if (signaturesUpdated > completed || completed - signaturesUpdated > 24 * 60 * 60 * 1_000) {
    ctx.addIssue({ code: "custom", path: ["signatureDatabaseUpdatedAtUtc"], message: "Scanner signatures must be current at scan completion." });
  }
});

export const IntakeScanReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  digest: Digest,
  body: IntakeScanReceiptBodyV1,
});

export type IntakeRepresentationV1 = z.infer<typeof IntakeRepresentationV1>;
export type SealedIntakeBodyV1 = z.infer<typeof SealedIntakeBodyV1>;
export type SealedIntakeV1 = z.infer<typeof SealedIntakeV1>;
export type IntakeErrorCodeV1 = z.infer<typeof IntakeErrorCodeV1>;
export type IntakeCreateRequestV1 = z.infer<typeof IntakeCreateRequestV1>;
export type IntakeCreateResponseV1 = z.infer<typeof IntakeCreateResponseV1>;
export type IntakeAttachmentStatusV1 = z.infer<typeof IntakeAttachmentStatusV1>;
export type IntakeAttachmentRemovalV1 = z.infer<typeof IntakeAttachmentRemovalV1>;
export type IntakeUploadResponseV1 = z.infer<typeof IntakeUploadResponseV1>;
export type IntakeAttachmentStateV1 = z.infer<typeof IntakeAttachmentStateV1>;
export type IntakeScanReceiptBodyV1 = z.infer<typeof IntakeScanReceiptBodyV1>;
export type IntakeScanReceiptV1 = z.infer<typeof IntakeScanReceiptV1>;
export type IntakeScanClaimV1 = z.infer<typeof IntakeScanClaimV1>;
