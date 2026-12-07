import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const DataClass = z.enum([
  "credential_material", "financial_data", "health_data", "personal_data", "security_sensitive", "workspace_private",
]);
const AllPossibleGeneratedTextClasses = [
  "credential_material", "financial_data", "health_data", "personal_data", "security_sensitive", "workspace_private",
] as const;

const FutureInputOutputBoundV1 = z.strictObject({
  producerNodeId: Identifier,
  port: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  schemaRef: Identifier,
  schemaRevisionId: z.uuid(),
  schemaRevision: Identifier,
  schemaDigest: Digest,
  maxMaterializedBytes: z.number().int().min(1).max(2_147_483_647),
});

export const FutureInputPromptByteBoundV1Body = z.strictObject({
  schemaVersion: z.literal(1),
  assurance: z.literal("prompt_utf8_byte_upper_bound_only"),
  method: z.literal("renderer_sixfold_json_string_escape_bound_v1"),
  candidateId: z.uuid(),
  candidateDigest: Digest,
  nodeId: Identifier,
  rendererRevision: Identifier,
  fixedInputsDigest: Digest,
  schemaSnapshotDigest: Digest,
  outputs: z.array(FutureInputOutputBoundV1).min(1).max(32).refine((items) => {
    const keys = items.map((item) => `${item.producerNodeId}\0${item.port}`);
    return new Set(keys).size === keys.length && keys.every((key, index) => index === 0 || keys[index - 1]! < key);
  }),
  maxFutureOutputBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  maximumRenderedPromptUtf8Bytes: z.number().int().min(1).max(1_048_576),
  maximumProviderRequestUtf8Bytes: z.number().int().min(1).max(5_242_880),
  providerRequestSerializerRevision: z.literal("noitra-provider-request-json-c14n-v1"),
  fixedInputPromptDigest: Digest,
  taxonomyRevision: z.literal("noitra-data-taxonomy-v1"),
  taxonomyDigest: Digest,
  requiredDataClasses: z.array(DataClass).length(AllPossibleGeneratedTextClasses.length)
    .refine((items) => items.every((item, index) => item === AllPossibleGeneratedTextClasses[index])),
}).superRefine((value, ctx) => {
  const expectedByteTotal = value.outputs.reduce((sum, output) => sum + output.maxMaterializedBytes, 0);
  if (!Number.isSafeInteger(expectedByteTotal) || expectedByteTotal !== value.maxFutureOutputBytes) {
    ctx.addIssue({ code: "custom", path: ["maxFutureOutputBytes"], message: "Future output byte total must equal the exact declared edge-output ceiling sum." });
  }
});

export const FutureInputPromptByteBoundV1 = z.strictObject({
  ...FutureInputPromptByteBoundV1Body.shape,
  digest: Digest,
}).superRefine((value, ctx) => {
  const expectedByteTotal = value.outputs.reduce((sum, output) => sum + output.maxMaterializedBytes, 0);
  if (!Number.isSafeInteger(expectedByteTotal) || expectedByteTotal !== value.maxFutureOutputBytes) {
    ctx.addIssue({ code: "custom", path: ["maxFutureOutputBytes"], message: "Future output byte total must equal the exact declared edge-output ceiling sum." });
  }
});

const TokenCount = z.number().int().min(0).max(2_147_483_647);
export const FutureInputTokenFitEvidenceV1Body = z.strictObject({
  schemaVersion: z.literal(1),
  assurance: z.literal("byte_ceiling_with_empirical_margin_not_guarantee"),
  futureInputBoundDigest: Digest,
  providerRequestByteCeiling: z.number().int().min(1).max(5_242_880),
  profileDigest: Digest,
  policyDigest: Digest,
  calibrationDigest: Digest,
  apiSurface: z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1", "groq_chat_completions_json_v1"]),
  requestedModelId: z.string().min(1).max(512),
  deploymentRevisionId: z.uuid(),
  routeRevision: Identifier,
  adapterRevision: Identifier,
  serializerRevision: z.literal("noitra-provider-request-json-c14n-v1"),
  tokenizerRevision: Identifier,
  modalityProfileDigest: Digest,
  localInputTokenCeiling: TokenCount,
  maximumObservedPositiveErrorTokens: TokenCount,
  maximumObservedPositiveErrorPpm: TokenCount,
  appliedSafetyMarginTokens: TokenCount,
  inputTokenUpperBound: TokenCount,
  maxInputTokens: TokenCount,
  reservedOutputTokens: z.number().int().min(1).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  contextWindowTokens: z.number().int().min(1).max(2_147_483_647),
  sampleCount: z.number().int().min(8).max(100_000),
  contributingObservationIds: z.array(z.uuid()).min(8).max(100_000).refine((ids) =>
    new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id)),
  newestObservationAtUtc: z.iso.datetime(),
  measuredAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
}).superRefine((value, ctx) => {
  const scale = 1_000_000n;
  const estimate = BigInt(value.localInputTokenCeiling);
  const scaledError = (estimate * BigInt(value.maximumObservedPositiveErrorPpm) + scale - 1n) / scale;
  const observedError = BigInt(value.maximumObservedPositiveErrorTokens);
  const expectedUpper = estimate + (scaledError > observedError ? scaledError : observedError)
    + BigInt(value.appliedSafetyMarginTokens);
  if (value.providerRequestByteCeiling !== value.localInputTokenCeiling
    || expectedUpper > 2_147_483_647n || expectedUpper !== BigInt(value.inputTokenUpperBound)
    || value.inputTokenUpperBound > value.maxInputTokens
    || value.maxInputTokens + value.reservedOutputTokens > value.contextWindowTokens
    || value.inputTokenUpperBound + value.reservedOutputTokens > value.contextWindowTokens
    || value.reservedOutputTokens > value.maxOutputTokens
    || value.sampleCount !== value.contributingObservationIds.length
    || Date.parse(value.newestObservationAtUtc) > Date.parse(value.measuredAtUtc)
    || Date.parse(value.measuredAtUtc) >= Date.parse(value.validUntilUtc)) {
    ctx.addIssue({ code: "custom", message: "Future-input token fit must preserve its byte ceiling, empirical margin, context, and freshness bounds." });
  }
});
export const FutureInputTokenFitEvidenceV1 = z.strictObject({
  ...FutureInputTokenFitEvidenceV1Body.shape,
  digest: Digest,
}).superRefine((value, ctx) => {
  const { digest: _digest, ...body } = value;
  const parsed = FutureInputTokenFitEvidenceV1Body.safeParse(body);
  if (!parsed.success) ctx.addIssue({ code: "custom", message: "Sealed future-input token-fit evidence must satisfy its body invariants." });
});

export const FutureInputClassificationEnvelopeV1Body = z.strictObject({
  schemaVersion: z.literal(1),
  assurance: z.literal("all_taxonomy_classes_possible"),
  futureInputBoundDigest: Digest,
  taxonomyRevision: z.literal("noitra-data-taxonomy-v1"),
  taxonomyDigest: Digest,
  requiredDataClasses: z.array(DataClass).length(AllPossibleGeneratedTextClasses.length)
    .refine((items) => items.every((item, index) => item === AllPossibleGeneratedTextClasses[index])),
});
export const FutureInputClassificationEnvelopeV1 = z.strictObject({
  ...FutureInputClassificationEnvelopeV1Body.shape,
  digest: Digest,
}).superRefine((value, ctx) => {
  const { digest: _digest, ...body } = value;
  const parsed = FutureInputClassificationEnvelopeV1Body.safeParse(body);
  if (!parsed.success) ctx.addIssue({ code: "custom", message: "Future-input classification must retain the complete taxonomy upper set." });
});

export type FutureInputPromptByteBound = z.infer<typeof FutureInputPromptByteBoundV1>;
export type FutureInputTokenFitEvidence = z.infer<typeof FutureInputTokenFitEvidenceV1>;
export type FutureInputClassificationEnvelope = z.infer<typeof FutureInputClassificationEnvelopeV1>;
