import { z } from "zod";
import { DataClassificationDispatchProofV1 } from "./data-classification.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const TokenCount = z.number().int().min(0).max(2_147_483_647);
const Modality = z.enum(["text", "image", "audio", "video", "document", "tool", "structured_output"]);
const ModalityKinds = z.array(Modality).min(1).max(7).refine((items) =>
  new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item));
const DataClassIds = z.array(Identifier).min(1).max(64).refine((ids) =>
  new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id));
const PositivePostgresBigintText = z.string().regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);

function matchesEmpiricalTokenUpperBound(value: {
  localInputTokenEstimate: number;
  maximumObservedPositiveErrorTokens: number;
  maximumObservedPositiveErrorPpm: number;
  appliedSafetyMarginTokens: number;
  inputTokenUpperBound: number;
}): boolean {
  const scale = 1_000_000n;
  const estimate = BigInt(value.localInputTokenEstimate);
  const scaledError = (estimate * BigInt(value.maximumObservedPositiveErrorPpm) + scale - 1n) / scale;
  const observedError = BigInt(value.maximumObservedPositiveErrorTokens);
  const expectedUpper = estimate + (scaledError > observedError ? scaledError : observedError)
    + BigInt(value.appliedSafetyMarginTokens);
  return expectedUpper <= 2_147_483_647n && expectedUpper === BigInt(value.inputTokenUpperBound);
}

/** Full immutable request authority for the empirical token-fit protocol. */
export const ExecutionRequestProofV2Body = z.strictObject({
  schemaVersion: z.literal(2),
  workspaceId: z.uuid(),
  runId: z.uuid(),
  laneId: z.uuid(),
  attemptId: z.uuid(),
  nodeId: Identifier,
  bindingGeneration: z.number().int().min(1).max(2_147_483_647),
  attemptOrdinal: z.number().int().min(1).max(5),
  adapterRevision: Identifier,
  routeRevision: Identifier,
  providerId: z.uuid(),
  modelIdentityId: z.uuid(),
  requestedModelId: z.string().min(1).max(512),
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  dataPolicyDigest: Digest,
  dataClassificationDigest: Digest,
  requiredDataClasses: DataClassIds,
    dataClassificationDispatchProof: DataClassificationDispatchProofV1.optional(),
  endpointConfigDigest: Digest,
  deploymentRevisionId: z.uuid(),
  routeBindingDigest: Digest,
  credentialSourceKind: z.enum(["byok_entitlement", "managed_pool_grant"]),
  credentialEpoch: PositivePostgresBigintText.nullable(),
  requestPayloadDigest: Digest,
  requestPayloadBytes: z.number().int().min(1).max(5_242_880),
  maxRequestPayloadBytes: z.number().int().min(1).max(5_242_880),
  localInputTokenEstimate: TokenCount,
  inputTokenUpperBound: TokenCount,
  maxInputTokens: TokenCount,
  reservedOutputTokens: TokenCount,
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  contextWindowTokens: z.number().int().min(1).max(2_147_483_647),
  tokenCounterProfileDigest: Digest,
  calibrationPolicyDigest: Digest,
  calibrationDigest: Digest,
  tokenFitEvidenceDigest: Digest,
  outputSchemaDigest: Digest.nullable(),
  outputSchemaValidatorRevision: Identifier.nullable(),
  allowedOutputBytes: z.number().int().min(1).max(2_097_152),
  allowedOutputTokens: TokenCount,
  deadlineUtc: z.iso.datetime(),
  createdAtUtc: z.iso.datetime(),
}).superRefine((value, ctx) => {
  if (value.requestPayloadBytes > value.maxRequestPayloadBytes
    || value.localInputTokenEstimate > value.inputTokenUpperBound
    || value.inputTokenUpperBound > value.maxInputTokens
    || value.reservedOutputTokens > value.maxOutputTokens
    || value.allowedOutputTokens > value.reservedOutputTokens
    || value.inputTokenUpperBound + value.reservedOutputTokens > value.contextWindowTokens
    || ((value.outputSchemaDigest === null) !== (value.outputSchemaValidatorRevision === null))
    || Date.parse(value.createdAtUtc) >= Date.parse(value.deadlineUtc)) {
    ctx.addIssue({ code: "custom", message: "V2 request proof must fit its empirically calibrated, pinned request bounds." });
  }
});
export const ExecutionRequestProofV2 = z.strictObject({
  ...ExecutionRequestProofV2Body.shape,
  digest: Digest,
}).superRefine((value, ctx) => {
  if (value.requestPayloadBytes > value.maxRequestPayloadBytes
    || value.localInputTokenEstimate > value.inputTokenUpperBound
    || value.inputTokenUpperBound > value.maxInputTokens
    || value.reservedOutputTokens > value.maxOutputTokens
    || value.allowedOutputTokens > value.reservedOutputTokens
    || value.inputTokenUpperBound + value.reservedOutputTokens > value.contextWindowTokens
    || ((value.outputSchemaDigest === null) !== (value.outputSchemaValidatorRevision === null))
    || Date.parse(value.createdAtUtc) >= Date.parse(value.deadlineUtc)) {
    ctx.addIssue({ code: "custom", message: "V2 request proof must fit its empirically calibrated, pinned request bounds." });
  }
});
export type ExecutionRequestProofV2 = z.infer<typeof ExecutionRequestProofV2>;

/** One exact model/API/serializer/tokenizer/modality calibration stratum. */
export const TokenCounterProfileV2 = z.strictObject({
  // The proof is V2, but the persisted calibration samples deliberately retain
  // the already-authenticated V1 profile shape. New profile dimensions require
  // a separate calibration migration and must never be inferred here.
  schemaVersion: z.literal(1),
  providerId: z.uuid(),
  requestedModelId: z.string().min(1).max(512),
  modelRevision: Identifier,
  apiSurface: Identifier,
  routeRevision: Identifier,
  adapterRevision: Identifier,
  serializerRevision: Identifier,
  tokenizerRevision: Identifier,
  modalityKinds: ModalityKinds,
  modalityProfileDigest: Digest,
});
export type TokenCounterProfileV2 = z.infer<typeof TokenCounterProfileV2>;

/**
 * Versioned execution evidence for a calibrated local estimate. The receipt
 * records an empirical margin, never an exact or guaranteed provider count.
 */
export const ExecutionTokenFitEvidenceV2Body = z.strictObject({
  schemaVersion: z.literal(2),
  assurance: z.literal("empirical_margin_not_guarantee"),
  requestPayloadDigest: Digest,
  profileDigest: Digest,
  policyDigest: Digest,
  calibrationDigest: Digest,
  modalityProfileDigest: Digest,
  modalityKinds: ModalityKinds,
  localInputTokenEstimate: TokenCount,
  maximumObservedPositiveErrorTokens: TokenCount,
  maximumObservedPositiveErrorPpm: TokenCount,
  appliedSafetyMarginTokens: TokenCount,
  inputTokenUpperBound: TokenCount,
  maxInputTokens: TokenCount,
  reservedOutputTokens: TokenCount,
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  contextWindowTokens: z.number().int().min(1).max(2_147_483_647),
  sampleCount: z.number().int().min(8).max(100_000),
  contributingObservationIds: z.array(z.uuid()).min(8).max(100_000).refine((ids) =>
    new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
  newestObservationAtUtc: z.iso.datetime(),
  measuredAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
}).superRefine((value, ctx) => {
  if (value.inputTokenUpperBound < value.localInputTokenEstimate
    || !matchesEmpiricalTokenUpperBound(value)
    || value.sampleCount !== value.contributingObservationIds.length
    || value.inputTokenUpperBound > value.maxInputTokens
    || value.reservedOutputTokens > value.maxOutputTokens
    || value.inputTokenUpperBound + value.reservedOutputTokens > value.contextWindowTokens
    || Date.parse(value.newestObservationAtUtc) > Date.parse(value.measuredAtUtc)
    || Date.parse(value.measuredAtUtc) >= Date.parse(value.validUntilUtc)) {
    ctx.addIssue({ code: "custom", message: "Calibrated token-fit evidence must be conservative, in-context, and time-bounded." });
  }
});

export const ExecutionTokenFitEvidenceV2 = z.strictObject({
  ...ExecutionTokenFitEvidenceV2Body.shape,
  digest: Digest,
}).superRefine((value, ctx) => {
  if (value.inputTokenUpperBound < value.localInputTokenEstimate
    || !matchesEmpiricalTokenUpperBound(value)
    || value.sampleCount !== value.contributingObservationIds.length
    || value.inputTokenUpperBound > value.maxInputTokens
    || value.reservedOutputTokens > value.maxOutputTokens
    || value.inputTokenUpperBound + value.reservedOutputTokens > value.contextWindowTokens
    || Date.parse(value.newestObservationAtUtc) > Date.parse(value.measuredAtUtc)
    || Date.parse(value.measuredAtUtc) >= Date.parse(value.validUntilUtc)) {
    ctx.addIssue({ code: "custom", message: "Calibrated token-fit evidence must be conservative, in-context, and time-bounded." });
  }
});
export type ExecutionTokenFitEvidenceV2 = z.infer<typeof ExecutionTokenFitEvidenceV2>;

/** Route-time receipt binds the same empirical evidence to one planned node. */
export const RouteTokenFitEvidenceV2Body = z.strictObject({
  schemaVersion: z.literal(2),
  assurance: z.literal("empirical_margin_not_guarantee"),
  planDigest: Digest,
  nodeId: Identifier,
  routeRevision: Identifier,
  adapterRevision: Identifier,
  deploymentRevisionId: z.uuid(),
  requestPayloadDigest: Digest,
  profileDigest: Digest,
  tokenizerRevision: Identifier,
  policyDigest: Digest,
  calibrationDigest: Digest,
  modalityProfileDigest: Digest,
  modalityKinds: ModalityKinds,
  localInputTokenEstimate: TokenCount,
  maximumObservedPositiveErrorTokens: TokenCount,
  maximumObservedPositiveErrorPpm: TokenCount,
  appliedSafetyMarginTokens: TokenCount,
  inputTokenUpper: TokenCount,
  maxInputTokens: TokenCount,
  outputTokenUpper: z.number().int().min(1).max(2_147_483_647),
  reservedOutputTokens: TokenCount,
  contextTokenLimit: z.number().int().min(1).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  sampleCount: z.number().int().min(8).max(100_000),
  contributingObservationIds: z.array(z.uuid()).min(8).max(100_000).refine((ids) =>
    new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
  newestObservationAtUtc: z.iso.datetime(),
  measuredAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
}).superRefine((value, ctx) => {
  const scale = 1_000_000n;
  const estimate = BigInt(value.localInputTokenEstimate);
  const scaledError = (estimate * BigInt(value.maximumObservedPositiveErrorPpm) + scale - 1n) / scale;
  const observedError = BigInt(value.maximumObservedPositiveErrorTokens);
  const expectedUpper = estimate + (scaledError > observedError ? scaledError : observedError)
    + BigInt(value.appliedSafetyMarginTokens);
  if (value.inputTokenUpper < value.localInputTokenEstimate
    || expectedUpper > 2_147_483_647n || expectedUpper !== BigInt(value.inputTokenUpper)
    || value.inputTokenUpper > value.maxInputTokens
    || value.sampleCount !== value.contributingObservationIds.length
    || value.outputTokenUpper !== value.reservedOutputTokens
    || value.inputTokenUpper + value.reservedOutputTokens > value.contextTokenLimit
    || value.outputTokenUpper > value.maxOutputTokens
    || Date.parse(value.newestObservationAtUtc) > Date.parse(value.measuredAtUtc)
    || Date.parse(value.measuredAtUtc) >= Date.parse(value.validUntilUtc)) {
    ctx.addIssue({ code: "custom", message: "Route token-fit evidence must match its empirical bound, fit the pinned context, and remain current." });
  }
});

export const RouteTokenFitEvidenceV2 = z.strictObject({
  ...RouteTokenFitEvidenceV2Body.shape,
  digest: Digest,
}).superRefine((value, ctx) => {
  const scale = 1_000_000n;
  const estimate = BigInt(value.localInputTokenEstimate);
  const scaledError = (estimate * BigInt(value.maximumObservedPositiveErrorPpm) + scale - 1n) / scale;
  const observedError = BigInt(value.maximumObservedPositiveErrorTokens);
  const expectedUpper = estimate + (scaledError > observedError ? scaledError : observedError)
    + BigInt(value.appliedSafetyMarginTokens);
  if (value.inputTokenUpper < value.localInputTokenEstimate
    || expectedUpper > 2_147_483_647n || expectedUpper !== BigInt(value.inputTokenUpper)
    || value.inputTokenUpper > value.maxInputTokens
    || value.sampleCount !== value.contributingObservationIds.length
    || value.outputTokenUpper !== value.reservedOutputTokens
    || value.inputTokenUpper + value.reservedOutputTokens > value.contextTokenLimit
    || value.outputTokenUpper > value.maxOutputTokens
    || Date.parse(value.newestObservationAtUtc) > Date.parse(value.measuredAtUtc)
    || Date.parse(value.measuredAtUtc) >= Date.parse(value.validUntilUtc)) {
    ctx.addIssue({ code: "custom", message: "Route token-fit evidence must match its empirical bound, fit the pinned context, and remain current." });
  }
});
export type RouteTokenFitEvidenceV2 = z.infer<typeof RouteTokenFitEvidenceV2>;
