import { z } from "zod";
import { DataClassificationDispatchProofV1 } from "../v2/data-classification.js";
import { PositivePostgresBigintTextV1, RegistryEndpointConfigV1 } from "./registry.js";
import { PlanCandidateV1, PlanNodeKindV1 } from "./plan.js";

const Uuid = z.uuid();
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const DataClassIdsV1 = z.array(Identifier).min(1).max(64)
  .refine((ids) => new Set(ids).size === ids.length && ids.every((id, index) => index === 0 || ids[index - 1]! < id),
    "Data class identifiers must be unique and in stable ASCII order.");
const Sequence = z.number().int().min(1).max(2_147_483_647);
const CanonicalQuantity = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
export const EXECUTION_MAX_OUTPUT_BYTES_V1 = 2_097_152;
export const EXECUTION_MAX_ATTEMPTS_V1 = 5;
/** Canonical app-owned operation authorized by a model execution grant. */
export const MODEL_GENERATE_OPERATION_V1 = "model.generate" as const;
export const OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 = "noitra.openai.chat-completions-sse.v1" as const;
export const FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 = "noitra.fireworks.chat-completions-sse.v1" as const;
export const ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1 = "noitra.anthropic.messages-sse.v1" as const;
export const XAI_RESPONSES_ADAPTER_REVISION_V1 = "noitra.xai.responses-sse.v1" as const;
export const COHERE_CHAT_V2_ADAPTER_REVISION_V1 = "noitra.cohere.chat-v2-sse.v1" as const;
export const MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 = "noitra.mistral.chat-completions-sse.v1" as const;
export const OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 = "noitra.openrouter.chat-completions-sse.v1" as const;
export const GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1 = "noitra.groq.chat-completions-json.v1" as const;
function validatePinnedHttpsEndpoint(
  value: { endpointUrl: string; allowedOrigin: string },
  pathSuffix: string,
  ctx: z.RefinementCtx,
): void {
  const endpoint = new URL(value.endpointUrl);
  const origin = new URL(value.allowedOrigin);
  if (endpoint.protocol !== "https:" || origin.protocol !== "https:"
    || endpoint.username !== "" || endpoint.password !== "" || endpoint.search !== "" || endpoint.hash !== ""
    || origin.username !== "" || origin.password !== "" || origin.pathname !== "/" || origin.search !== "" || origin.hash !== ""
    || value.allowedOrigin !== origin.origin || endpoint.origin !== origin.origin
    || !endpoint.pathname.endsWith(pathSuffix)) {
    ctx.addIssue({ code: "custom", path: ["endpointUrl"], message: "Provider endpoint must use HTTPS, the exact approved origin, and the registered API path." });
  }
}

/** Immutable OpenAI Chat Completions endpoint contract pinned by an execution request proof. */
export const OpenAiChatCompletionsEndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1),
  apiSurface: z.literal("openai_chat_completions_sse_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.url(),
}).superRefine((value, ctx) => validatePinnedHttpsEndpoint(value, "/chat/completions", ctx));

/** Immutable Fireworks Chat Completions endpoint contract with its own wire profile. */
export const FireworksChatCompletionsEndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1),
  apiSurface: z.literal("fireworks_chat_completions_sse_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.url(),
}).superRefine((value, ctx) => validatePinnedHttpsEndpoint(value, "/chat/completions", ctx));

/** Immutable native Anthropic Messages endpoint contract pinned by an execution request proof. */
export const AnthropicMessagesEndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1),
  apiSurface: z.literal("anthropic_messages_sse_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.url(),
  apiVersion: z.iso.date(),
  workspaceId: z.string().regex(/^wrkspc_[A-Za-z0-9]+$/u).optional(),
}).superRefine((value, ctx) => validatePinnedHttpsEndpoint(value, "/v1/messages", ctx));

/** Immutable xAI Responses endpoint; the legacy Chat Completions surface is not used. */
export const XaiResponsesEndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(XAI_RESPONSES_ADAPTER_REVISION_V1),
  apiSurface: z.literal("xai_responses_sse_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.url(),
}).superRefine((value, ctx) => validatePinnedHttpsEndpoint(value, "/v1/responses", ctx));

/** Immutable, dedicated Cohere Chat v2 endpoint profile. */
export const CohereChatV2EndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(COHERE_CHAT_V2_ADAPTER_REVISION_V1),
  apiSurface: z.literal("cohere_chat_v2_sse_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.url(),
}).superRefine((value, ctx) => validatePinnedHttpsEndpoint(value, "/v2/chat", ctx));

/** Immutable native Mistral Chat Completions endpoint profile. */
export const MistralChatCompletionsEndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1),
  apiSurface: z.literal("mistral_chat_completions_sse_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.url(),
}).superRefine((value, ctx) => validatePinnedHttpsEndpoint(value, "/v1/chat/completions", ctx));

/** Immutable OpenRouter Chat Completions endpoint with a provider-owned fixed origin. */
export const OpenRouterChatCompletionsEndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1),
  apiSurface: z.literal("openrouter_chat_completions_sse_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.literal("https://openrouter.ai"),
}).superRefine((value, ctx) => {
  validatePinnedHttpsEndpoint(value, "/api/v1/chat/completions", ctx);
  if (value.endpointUrl !== "https://openrouter.ai/api/v1/chat/completions") {
    ctx.addIssue({ code: "custom", path: ["endpointUrl"], message: "OpenRouter endpoint must use the registered API path." });
  }
});

/** Immutable Groq Chat Completions JSON endpoint; non-streaming preserves explicit terminal usage. */
export const GroqChatCompletionsJsonEndpointConfigV1 = z.strictObject({
  schemaVersion: z.literal(1),
  adapterRevision: z.literal(GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1),
  apiSurface: z.literal("groq_chat_completions_json_v1"),
  endpointUrl: z.url(),
  allowedOrigin: z.url(),
}).superRefine((value, ctx) => {
  validatePinnedHttpsEndpoint(value, "/chat/completions", ctx);
  if (value.allowedOrigin !== "https://api.groq.com"
    || value.endpointUrl !== "https://api.groq.com/openai/v1/chat/completions") {
    ctx.addIssue({ code: "custom", path: ["endpointUrl"], message: "Groq Chat Completions must use its pinned production endpoint." });
  }
});

export const ProviderEndpointConfigV1 = z.discriminatedUnion("apiSurface", [
  OpenAiChatCompletionsEndpointConfigV1,
  FireworksChatCompletionsEndpointConfigV1,
  AnthropicMessagesEndpointConfigV1,
  XaiResponsesEndpointConfigV1,
  CohereChatV2EndpointConfigV1,
  MistralChatCompletionsEndpointConfigV1,
  OpenRouterChatCompletionsEndpointConfigV1,
  GroqChatCompletionsJsonEndpointConfigV1,
]);

/** Lease-fenced endpoint source returned by the worker-only registry reader. */
export const ExecutionProviderEndpointSourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workerId: Uuid,
  workspaceId: Uuid,
  executionJobId: Uuid,
  routeBindingId: Uuid,
  routeBindingDigest: Digest,
  runId: Uuid,
  laneId: Uuid,
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: Identifier,
  leaseFence: PositivePostgresBigintTextV1,
  deploymentRevisionId: Uuid,
  catalogSnapshotId: Uuid,
  registryConfig: RegistryEndpointConfigV1,
});

export type OpenAiChatCompletionsEndpointConfig = z.infer<typeof OpenAiChatCompletionsEndpointConfigV1>;
export type FireworksChatCompletionsEndpointConfig = z.infer<typeof FireworksChatCompletionsEndpointConfigV1>;
export type OpenRouterChatCompletionsEndpointConfig = z.infer<typeof OpenRouterChatCompletionsEndpointConfigV1>;
export type AnthropicMessagesEndpointConfig = z.infer<typeof AnthropicMessagesEndpointConfigV1>;
export type ProviderEndpointConfig = z.infer<typeof ProviderEndpointConfigV1>;
const BoundedText = (maxBytes: number) => z.string().refine(
  (value) => new TextEncoder().encode(value).byteLength <= maxBytes,
  `Text must be at most ${maxBytes} UTF-8 bytes.`,
);

/** Exact digest references for the direct predecessor artifacts consumed by one DAG node. */
export const ExecutionRequestInputArtifactV1 = z.strictObject({
  nodeId: Identifier,
  artifactDigest: Digest,
});

/** Immutable proof of the exact authorized request metadata. It deliberately contains no secret or prompt bytes. */
const ExecutionRequestProofFieldsV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  attemptId: Uuid,
  nodeId: Identifier,
  bindingGeneration: z.number().int().min(1).max(2_147_483_647),
  attemptOrdinal: z.number().int().min(1).max(EXECUTION_MAX_ATTEMPTS_V1),
  adapterRevision: Identifier,
  providerId: Uuid,
  modelIdentityId: Uuid,
  requestedModelId: z.string().min(1).max(512),
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  dataPolicyDigest: Digest,
  dataClassificationDigest: Digest,
  requiredDataClasses: DataClassIdsV1,
  dataClassificationDispatchProof: DataClassificationDispatchProofV1.optional(),
  endpointConfigDigest: Digest,
  deploymentRevisionId: Uuid,
  routeBindingDigest: Digest,
  credentialSourceKind: z.enum(["byok_entitlement", "managed_pool_grant"]),
  credentialEpoch: PositivePostgresBigintTextV1.nullable(),
  requestPayloadDigest: Digest,
  requestPayloadBytes: z.number().int().min(1).max(5_242_880),
  inputArtifacts: z.array(ExecutionRequestInputArtifactV1).max(15).superRefine((refs, ctx) => {
    const ids = refs.map((ref) => ref.nodeId);
    if (new Set(ids).size !== ids.length || ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) {
      ctx.addIssue({ code: "custom", message: "Direct input artifacts must be unique and sorted by node ID." });
    }
  }).optional(),
  maxRequestPayloadBytes: z.number().int().min(1).max(5_242_880),
  inputTokenUpperBound: z.number().int().min(0).max(2_147_483_647),
  maxInputTokens: z.number().int().min(0).max(2_147_483_647),
  reservedOutputTokens: z.number().int().min(0).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(0).max(2_147_483_647),
  contextWindowTokens: z.number().int().min(1).max(2_147_483_647),
  tokenCountMethod: z.enum(["exact_tokenizer", "certified_upper_bound", "empirical_calibrated_upper_bound"]),
  tokenCountMethodRevision: Identifier,
  tokenizerRevision: Identifier.nullable(),
  tokenCountEvidenceDigest: Digest,
  outputSchemaDigest: Digest.nullable(),
  outputSchemaValidatorRevision: Identifier.nullable(),
  allowedOutputBytes: z.number().int().min(1).max(EXECUTION_MAX_OUTPUT_BYTES_V1),
  allowedOutputTokens: z.number().int().min(0).max(2_147_483_647),
  deadlineUtc: z.iso.datetime(),
  createdAtUtc: z.iso.datetime(),
});
const requestFitsPinnedBounds = (value: z.infer<typeof ExecutionRequestProofFieldsV1>) =>
  value.requestPayloadBytes <= value.maxRequestPayloadBytes
  && value.inputTokenUpperBound <= value.maxInputTokens
  && value.reservedOutputTokens <= value.maxOutputTokens
  && value.inputTokenUpperBound + value.reservedOutputTokens <= value.contextWindowTokens
  && Date.parse(value.createdAtUtc) < Date.parse(value.deadlineUtc)
  && ((value.outputSchemaDigest === null) === (value.outputSchemaValidatorRevision === null))
  && (!(["exact_tokenizer", "empirical_calibrated_upper_bound"] as const).includes(value.tokenCountMethod as "exact_tokenizer" | "empirical_calibrated_upper_bound")
    || value.tokenizerRevision !== null);
export const ExecutionRequestProofBodyV1 = ExecutionRequestProofFieldsV1.refine(requestFitsPinnedBounds,
  "The rendered request must satisfy its pinned byte, tokenizer, output and context limits.");
export const ExecutionRequestProofV1 = ExecutionRequestProofFieldsV1.extend({ digest: Digest }).refine(requestFitsPinnedBounds,
  "The rendered request must satisfy its pinned byte, tokenizer, output and context limits.");

const ExecutionTokenCountEvidenceFieldsV1 = z.strictObject({
  schemaVersion: z.literal(1),
  requestPayloadDigest: Digest,
  method: z.enum(["exact_tokenizer", "certified_upper_bound", "empirical_calibrated_upper_bound"]),
  methodRevision: Identifier,
  tokenizerRevision: Identifier.nullable(),
  inputTokenUpperBound: z.number().int().min(0).max(2_147_483_647),
  maxInputTokens: z.number().int().min(0).max(2_147_483_647),
  reservedOutputTokens: z.number().int().min(0).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(0).max(2_147_483_647),
  contextWindowTokens: z.number().int().min(1).max(2_147_483_647),
  measuredAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
}).refine((value) => value.inputTokenUpperBound <= value.maxInputTokens
  && value.reservedOutputTokens <= value.maxOutputTokens
  && value.inputTokenUpperBound + value.reservedOutputTokens <= value.contextWindowTokens
  && (!(["exact_tokenizer", "empirical_calibrated_upper_bound"] as const).includes(value.method as "exact_tokenizer" | "empirical_calibrated_upper_bound")
    || value.tokenizerRevision !== null)
  && Date.parse(value.measuredAtUtc) < Date.parse(value.validUntilUtc),
"Token-count evidence must bind the exact request and fit the admitted context and output bounds.");
export const ExecutionTokenCountEvidenceBodyV1 = ExecutionTokenCountEvidenceFieldsV1;
export const ExecutionTokenCountEvidenceV1 = z.strictObject({ ...ExecutionTokenCountEvidenceFieldsV1.shape, digest: Digest }).refine(
  (value) => value.inputTokenUpperBound <= value.maxInputTokens
    && value.reservedOutputTokens <= value.maxOutputTokens
    && value.inputTokenUpperBound + value.reservedOutputTokens <= value.contextWindowTokens
    && (!(["exact_tokenizer", "empirical_calibrated_upper_bound"] as const).includes(value.method as "exact_tokenizer" | "empirical_calibrated_upper_bound")
      || value.tokenizerRevision !== null)
    && Date.parse(value.measuredAtUtc) < Date.parse(value.validUntilUtc),
  "Token-count evidence must bind the exact request and fit the admitted context and output bounds.",
);

export const ExecutionMeteredQuantityV1 = z.strictObject({
  observationKey: Identifier,
  providerCategory: z.string().min(1).max(128),
  canonicalCategory: Identifier,
  unit: z.enum(["token", "image", "audio_millisecond", "request", "byte", "millisecond", "accelerator_millisecond", "usd_microunit", "usd_tick"]),
  scope: Identifier,
  amount: CanonicalQuantity,
  sequence: Sequence,
});

/** Digest-bound, content-free actual provider input usage for later calibration. */
export const ProviderInputTokenUsageV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: Uuid,
  inputTokens: z.number().int().min(0).max(2_147_483_647),
  sourceDigest: Digest,
  sourceObservationDigests: z.array(Digest).max(257).refine((items) => new Set(items).size === items.length),
  components: z.array(z.strictObject({
    observationKey: Identifier,
    providerCategory: z.string().min(1).max(128),
    canonicalCategory: z.enum(["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "provider_input_tokens_for_fit"]),
    amount: CanonicalQuantity,
    sequence: Sequence,
  })).min(1).max(256)
    .refine((items) => items.every((item, index) => index === 0
      || items[index - 1]!.sequence < item.sequence
      || items[index - 1]!.sequence === item.sequence
        && (items[index - 1]!.canonicalCategory < item.canonicalCategory
          || items[index - 1]!.canonicalCategory === item.canonicalCategory
            && items[index - 1]!.observationKey < item.observationKey)))
    .refine((items) => new Set(items.map((item) => item.observationKey)).size === items.length,
      "Provider usage observation identities must be unique."),
  digest: Digest,
});

/** Content-free provider-reported metered quantities for later tariff reconciliation. */
export const ProviderMeteredUsageV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: Uuid,
  measuredAtUtc: z.iso.datetime(),
  sourceDigest: Digest,
  sourceObservationDigests: z.array(Digest).min(1).max(20_000)
    .refine((items) => new Set(items).size === items.length),
  components: z.array(z.strictObject({
    observationKey: Identifier,
    providerCategory: z.string().min(1).max(128),
    canonicalCategory: Identifier,
    unit: z.enum(["token", "image", "audio_millisecond", "request", "byte", "millisecond", "accelerator_millisecond", "usd_microunit", "usd_tick"]),
    scope: Identifier,
    aggregation: z.enum(["delta", "counter"]),
    amount: CanonicalQuantity,
  })).min(1).max(256).refine((items) => items.every((item, index) => index === 0
    || usageComponentKey(items[index - 1]!) < usageComponentKey(item)))
    .refine((items) => new Set(items.map((item) => item.observationKey)).size === items.length,
      "Provider metered usage keys must be unique."),
  digest: Digest,
});

function usageComponentKey(item: {
  canonicalCategory: string; scope: string; unit: string; observationKey: string;
}): string {
  return `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}\u0000${item.observationKey}`;
}

export const ExecutionProviderFrameV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("opened"), remoteRequestId: z.string().min(1).max(512).optional(), observedModel: z.string().min(1).max(512).optional() }),
  z.strictObject({ kind: z.literal("delta"), itemId: Identifier, index: z.number().int().min(0).max(1023), text: BoundedText(65_536) }),
  z.strictObject({ kind: z.literal("usage"), categories: z.array(ExecutionMeteredQuantityV1).max(64), aggregation: z.enum(["delta", "snapshot", "final"]) }),
  z.strictObject({ kind: z.literal("terminal"), finish: z.enum(["complete", "length", "refusal", "tool_request", "cancelled", "error"]), observedModel: z.string().min(1).max(512).optional() }),
  z.strictObject({ kind: z.literal("fault"), code: Identifier, retryClass: z.enum(["never", "known_not_sent", "ambiguous"]) }),
]);

export const ExecutionProviderObservationV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: Uuid,
  sequence: Sequence,
  observedAtUtc: z.iso.datetime(),
  frame: ExecutionProviderFrameV1,
});

/** Content-free provider telemetry. It deliberately excludes response text and remote request IDs. */
export const ExecutionProviderObservationMetadataFrameV1 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("opened"), observedModelDigest: Digest.nullable() }),
  z.strictObject({ kind: z.literal("delta"), itemId: Identifier, index: z.number().int().min(0).max(1023), textByteLength: z.number().int().min(0).max(65_536) }),
  z.strictObject({ kind: z.literal("usage"), categories: z.array(ExecutionMeteredQuantityV1).max(64), aggregation: z.enum(["delta", "snapshot", "final"]) }),
  z.strictObject({ kind: z.literal("terminal"), finish: z.enum(["complete", "length", "refusal", "tool_request", "cancelled", "error"]), observedModelDigest: Digest.nullable() }),
  z.strictObject({ kind: z.literal("fault"), code: Identifier, retryClass: z.enum(["never", "known_not_sent", "ambiguous"]) }),
]);

export const ExecutionProviderObservationMetadataBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: Uuid,
  sequence: Sequence,
  observedAtUtc: z.iso.datetime(),
  frame: ExecutionProviderObservationMetadataFrameV1,
});

export const ExecutionProviderObservationMetadataV1 = z.strictObject({
  ...ExecutionProviderObservationMetadataBodyV1.shape,
  digest: Digest,
});

/** Metadata for a complete candidate staged privately; it is not a publication or verification receipt. */
export const ExecutionCandidateArtifactBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  artifactId: Uuid,
  objectRef: Uuid,
  workspaceId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  attemptId: Uuid,
  nodeId: Identifier,
  bindingGeneration: z.number().int().min(1).max(2_147_483_647),
  requestProofDigest: Digest,
  finish: z.literal("complete"),
  observedModels: z.array(z.string().min(1).max(512)).max(2).refine((items) => new Set(items).size === items.length),
  contentSha256: Digest,
  byteLength: z.number().int().min(1).max(EXECUTION_MAX_OUTPUT_BYTES_V1),
  declaredMediaType: z.enum(["text/plain", "application/json"]),
  schemaValidation: z.strictObject({
    schemaDigest: Digest,
    validatorRevision: Identifier,
    validatedContentSha256: Digest,
    verdict: z.literal("pass"),
  }).nullable(),
});
export const ExecutionCandidateArtifactMetadataV1 = ExecutionCandidateArtifactBodyV1.omit({
  schemaVersion: true, contentSha256: true, byteLength: true,
});
export const ExecutionCandidateArtifactV1 = z.strictObject({
  schemaVersion: z.literal(1),
  body: ExecutionCandidateArtifactBodyV1,
  digest: Digest,
});

/** One immutable, schema-checked output port from a model or deterministic local DAG node. */
export const ExecutionNodeArtifactOutputV1 = z.strictObject({
  port: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  schemaRef: Identifier,
  objectRef: Uuid,
  declaredMediaType: z.enum(["text/plain", "application/json"]),
  contentSha256: Digest,
  byteLength: z.number().int().min(1).max(EXECUTION_MAX_OUTPUT_BYTES_V1),
  schemaValidation: z.strictObject({
    schemaDigest: Digest,
    validatorRevision: Identifier,
    validatedContentSha256: Digest,
    verdict: z.literal("pass"),
  }),
});

/** Exact content-free references to predecessor ports consumed by this node. */
export const ExecutionNodeArtifactInputV1 = z.strictObject({
  producerNodeId: Identifier,
  port: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  artifactDigest: Digest,
});

export const ExecutionNodeArtifactBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  artifactId: Uuid,
  workspaceId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  routeBindingId: Uuid,
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  executionJobId: Uuid,
  nodeId: Identifier,
  nodeKind: PlanNodeKindV1,
  planDigest: Digest,
  inputArtifacts: z.array(ExecutionNodeArtifactInputV1).max(32),
  outputs: z.array(ExecutionNodeArtifactOutputV1).min(1).max(16),
  createdAtUtc: z.iso.datetime(),
}).superRefine((artifact, ctx) => {
  const inputKeys = artifact.inputArtifacts.map((item) => `${item.producerNodeId}\u0000${item.port}`);
  if (new Set(inputKeys).size !== inputKeys.length
    || inputKeys.some((key, index) => index > 0 && inputKeys[index - 1]! >= key)) {
    ctx.addIssue({ code: "custom", path: ["inputArtifacts"], message: "Input artifacts must be unique and canonically ordered." });
  }
  const outputPorts = artifact.outputs.map((item) => item.port);
  if (new Set(outputPorts).size !== outputPorts.length
    || outputPorts.some((port, index) => index > 0 && outputPorts[index - 1]! >= port)) {
    ctx.addIssue({ code: "custom", path: ["outputs"], message: "Output artifacts must be unique and ordered by port." });
  }
  if (new Set(artifact.outputs.map((output) => output.objectRef)).size !== artifact.outputs.length) {
    ctx.addIssue({ code: "custom", path: ["outputs"], message: "Output object references must be unique within a node artifact." });
  }
  if (artifact.outputs.some((output) => output.schemaValidation.validatedContentSha256 !== output.contentSha256)
    || artifact.outputs.reduce((sum, output) => sum + output.byteLength, 0) > EXECUTION_MAX_OUTPUT_BYTES_V1) {
    ctx.addIssue({ code: "custom", path: ["outputs"], message: "Every output must be digest-validated and total materialized bytes must stay within the execution limit." });
  }
});

export const ExecutionNodeArtifactV1 = z.strictObject({
  schemaVersion: z.literal(1),
  body: ExecutionNodeArtifactBodyV1,
  digest: Digest,
});

/** Check that a complete node artifact set exactly follows the pinned plan's ports and edges. */
export const ExecutionNodeArtifactSetV1 = z.strictObject({
  schemaVersion: z.literal(1),
  plan: PlanCandidateV1,
  artifacts: z.array(ExecutionNodeArtifactV1).min(1).max(16),
}).superRefine((set, ctx) => {
  const byNode = new Map(set.artifacts.map((artifact) => [artifact.body.nodeId, artifact]));
  if (byNode.size !== set.artifacts.length) {
    ctx.addIssue({ code: "custom", path: ["artifacts"], message: "A node can have only one complete artifact manifest." });
  }
  for (const [index, artifact] of set.artifacts.entries()) {
    const node = set.plan.body.nodes.find((candidate) => candidate.id === artifact.body.nodeId);
    if (!node || artifact.body.planDigest !== set.plan.digest || artifact.body.nodeKind !== node.kind) {
      ctx.addIssue({ code: "custom", path: ["artifacts", index], message: "Artifact must bind to a node in the exact plan." });
      continue;
    }
    const expectedOutputs = node.outputs.map((output) => `${output.port}\u0000${output.schemaRef}`).sort();
    const actualOutputs = artifact.body.outputs.map((output) => `${output.port}\u0000${output.schemaRef}`).sort();
    if (JSON.stringify(expectedOutputs) !== JSON.stringify(actualOutputs)) {
      ctx.addIssue({ code: "custom", path: ["artifacts", index, "outputs"], message: "Artifact ports must exactly match the pinned plan node." });
    }
    const expectedInputs = node.inputs.filter((input) => input.kind === "edge")
      .map((input) => `${input.producerId}\u0000${input.port}`).sort();
    const actualInputs = artifact.body.inputArtifacts.map((input) => `${input.producerNodeId}\u0000${input.port}`).sort();
    if (JSON.stringify(expectedInputs) !== JSON.stringify(actualInputs)) {
      ctx.addIssue({ code: "custom", path: ["artifacts", index, "inputArtifacts"], message: "Artifact inputs must exactly cover the pinned predecessor edges." });
    }
    for (const reference of artifact.body.inputArtifacts) {
      const predecessor = byNode.get(reference.producerNodeId);
      const output = predecessor?.body.outputs.find((candidate) => candidate.port === reference.port);
      if (!predecessor || predecessor.digest !== reference.artifactDigest || !output) {
        ctx.addIssue({ code: "custom", path: ["artifacts", index, "inputArtifacts"], message: "Predecessor references must resolve to an exact artifact output." });
      }
    }
  }
});

export const ExecutionAttemptStatusV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: Uuid,
  dispatch: z.enum(["prepared", "send_permitted", "acceptance_observed", "known_not_sent", "definitive_rejected", "unknown", "finished"]),
  content: z.enum(["none", "buffering", "candidate_ready", "truncated", "refused", "invalid", "withheld"]),
  settlement: z.enum(["unstarted", "reserved", "estimated", "pending", "settled", "adjusted"]),
});

/** Receipt for an immutable, lease-bound prepared attempt; it does not authorize provider I/O. */
export const ExecutionAttemptPreparationReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: Uuid,
  attemptOrdinal: z.number().int().min(1).max(EXECUTION_MAX_ATTEMPTS_V1),
  leaseFence: PositivePostgresBigintTextV1,
  dispatch: z.literal("prepared"),
  content: z.literal("none"),
  settlement: z.literal("unstarted"),
  replayed: z.boolean(),
});

/** Database-issued one-use authorization evidence. It carries no credential bytes or user content. */
export const ExecutionSendPermitV1 = z.strictObject({
  schemaVersion: z.literal(1),
  permitId: Uuid,
  attemptId: Uuid,
  workspaceId: Uuid,
  runId: Uuid,
  laneId: Uuid,
  nodeId: Identifier,
  bindingGeneration: z.number().int().min(1).max(2_147_483_647),
  attemptOrdinal: z.number().int().min(1).max(EXECUTION_MAX_ATTEMPTS_V1),
  workerId: Uuid,
  leaseFence: PositivePostgresBigintTextV1,
  requestProofDigest: Digest,
  routeBindingDigest: Digest,
  state: z.literal("issued"),
  issuedAtUtc: z.iso.datetime(),
  expiresAtUtc: z.iso.datetime(),
}).refine((permit) => {
  const issued = Date.parse(permit.issuedAtUtc);
  const expires = Date.parse(permit.expiresAtUtc);
  return Number.isFinite(issued) && Number.isFinite(expires) && issued < expires && expires - issued <= 2_000;
}, "A send permit must be short-lived and expire within two seconds of issuance.");

/** Secret-free scope sent to a credential broker after this process consumes the exact permit. */
export const ExecutionCredentialResolutionRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  permit: ExecutionSendPermitV1,
  requestProof: ExecutionRequestProofV1,
  authorizationRef: Uuid,
  consumedAtUtc: z.iso.datetime(),
}).superRefine((request, ctx) => {
  const permit = request.permit;
  const proof = request.requestProof;
  const consumedAt = Date.parse(request.consumedAtUtc);
  if (permit.attemptId !== proof.attemptId || permit.workspaceId !== proof.workspaceId
    || permit.runId !== proof.runId || permit.laneId !== proof.laneId || permit.nodeId !== proof.nodeId
    || permit.bindingGeneration !== proof.bindingGeneration || permit.attemptOrdinal !== proof.attemptOrdinal
    || permit.requestProofDigest !== proof.digest || permit.routeBindingDigest !== proof.routeBindingDigest) {
    ctx.addIssue({ code: "custom", path: ["permit"], message: "Permit and request proof must identify the same exact execution scope." });
  }
  if (proof.credentialEpoch === null) {
    ctx.addIssue({ code: "custom", path: ["requestProof", "credentialEpoch"], message: "Provider credential resolution requires a pinned credential epoch." });
  }
  if (!Number.isFinite(consumedAt) || consumedAt < Date.parse(permit.issuedAtUtc)
    || consumedAt >= Date.parse(permit.expiresAtUtc) || consumedAt >= Date.parse(proof.deadlineUtc)
    || Date.parse(permit.expiresAtUtc) > Date.parse(proof.deadlineUtc)) {
    ctx.addIssue({ code: "custom", path: ["consumedAtUtc"], message: "Permit consumption must occur before permit and request expiry." });
  }
});

/** Non-secret receipt proving which one-use authorization produced the in-memory provider token. */
export const ExecutionCredentialLeaseMetadataV1 = z.strictObject({
  schemaVersion: z.literal(1),
  leaseId: Uuid,
  permitId: Uuid,
  authorizationRef: Uuid,
  credentialSourceKind: z.enum(["byok_entitlement", "managed_pool_grant"]),
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  providerId: Uuid,
  credentialEpoch: PositivePostgresBigintTextV1,
  routeBindingDigest: Digest,
  acquiredAtUtc: z.iso.datetime(),
  expiresAtUtc: z.iso.datetime(),
}).refine((lease) => {
  const acquired = Date.parse(lease.acquiredAtUtc);
  const expires = Date.parse(lease.expiresAtUtc);
  return Number.isFinite(acquired) && Number.isFinite(expires) && acquired < expires && expires - acquired <= 300_000;
}, "Credential leases must have a positive lifetime no longer than five minutes.");

/** Bounded projection of current authorization checks returned by a trusted internal boundary. */
export const ExecutionLiveAuthorizationProjectionV1 = z.strictObject({
  workerId: Uuid,
  claimFence: PositivePostgresBigintTextV1,
  checkedAtUtc: z.iso.datetime(),
  runActive: z.boolean(),
  laneActive: z.boolean(),
  cancellationRequested: z.boolean(),
  leaseCurrent: z.boolean(),
  attemptCurrent: z.boolean(),
  allocationHeld: z.boolean(),
  policyAllows: z.boolean(),
  dataPolicyDigest: Digest,
  dataClassificationDigest: Digest,
  requiredDataClasses: DataClassIdsV1,
  allowedDataClasses: DataClassIdsV1,
  routeCurrent: z.boolean(),
  endpointAllowed: z.boolean(),
  adapterRevision: Identifier,
  providerId: Uuid,
  modelIdentityId: Uuid,
  endpointConfigDigest: Digest,
  deploymentRevisionId: Uuid,
  operation: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/),
  credentialSourceKind: z.enum(["byok_entitlement", "managed_pool_grant"]),
  grantCurrent: z.boolean(),
  credentialEpoch: PositivePostgresBigintTextV1.nullable(),
});

export const ExecutionStreamLimitsV1 = z.strictObject({
  maxConnectionMs: z.number().int().min(100).max(3_000),
  maxTimeToFirstFrameMs: z.number().int().min(100).max(15_000),
  maxIdleGapMs: z.number().int().min(100).max(10_000),
  maxFrameBytes: z.number().int().min(1).max(65_536),
  maxResponseBytes: z.number().int().min(1).max(EXECUTION_MAX_OUTPUT_BYTES_V1),
  maxFrames: z.number().int().min(1).max(20_000),
  maxUsageObservations: z.number().int().min(1).max(256),
}).refine((value) => value.maxTimeToFirstFrameMs >= value.maxConnectionMs,
  "The first-frame deadline must not precede the connection deadline.");

export type ExecutionRequestProofBody = z.infer<typeof ExecutionRequestProofBodyV1>;
export type ExecutionRequestProof = z.infer<typeof ExecutionRequestProofV1>;
export type ExecutionTokenCountEvidenceBody = z.infer<typeof ExecutionTokenCountEvidenceBodyV1>;
export type ExecutionTokenCountEvidence = z.infer<typeof ExecutionTokenCountEvidenceV1>;
export type ExecutionMeteredQuantity = z.infer<typeof ExecutionMeteredQuantityV1>;
export type ProviderInputTokenUsage = z.infer<typeof ProviderInputTokenUsageV1>;
export type ProviderMeteredUsage = z.infer<typeof ProviderMeteredUsageV1>;
export type ExecutionProviderFrame = z.infer<typeof ExecutionProviderFrameV1>;
export type ExecutionProviderObservation = z.infer<typeof ExecutionProviderObservationV1>;
export type ExecutionProviderObservationMetadata = z.infer<typeof ExecutionProviderObservationMetadataV1>;
export type ExecutionCandidateArtifactBody = z.infer<typeof ExecutionCandidateArtifactBodyV1>;
export type ExecutionCandidateArtifactMetadata = z.infer<typeof ExecutionCandidateArtifactMetadataV1>;
export type ExecutionCandidateArtifact = z.infer<typeof ExecutionCandidateArtifactV1>;
export type ExecutionNodeArtifactOutput = z.infer<typeof ExecutionNodeArtifactOutputV1>;
export type ExecutionNodeArtifactInput = z.infer<typeof ExecutionNodeArtifactInputV1>;
export type ExecutionNodeArtifactBody = z.infer<typeof ExecutionNodeArtifactBodyV1>;
export type ExecutionNodeArtifact = z.infer<typeof ExecutionNodeArtifactV1>;
export type ExecutionAttemptStatus = z.infer<typeof ExecutionAttemptStatusV1>;
export type ExecutionAttemptPreparationReceipt = z.infer<typeof ExecutionAttemptPreparationReceiptV1>;
export type ExecutionSendPermit = z.infer<typeof ExecutionSendPermitV1>;
export type ExecutionCredentialResolutionRequest = z.infer<typeof ExecutionCredentialResolutionRequestV1>;
export type ExecutionCredentialLeaseMetadata = z.infer<typeof ExecutionCredentialLeaseMetadataV1>;
export type ExecutionLiveAuthorizationProjection = z.infer<typeof ExecutionLiveAuthorizationProjectionV1>;
export type ExecutionStreamLimits = z.infer<typeof ExecutionStreamLimitsV1>;
