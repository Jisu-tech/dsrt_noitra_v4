import { canonicalJson } from "@noitra/admission";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { get_encoding, type Tiktoken } from "tiktoken";
import { z } from "zod";
import { PROVIDER_REQUEST_MAX_BYTES_V1, PROVIDER_REQUEST_SERIALIZER_REVISION_V1, validateProviderRequestBodyV1 } from "./request-payload.js";

const ModelId = z.string().min(1).max(512)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const estimators = new Map<string, Tiktoken>();
const require = createRequire(import.meta.url);
const openAiModelEncodings = require("tiktoken/model_to_encoding.json") as Record<string, string>;

export type LocalProviderTokenEstimateV1 = {
  schemaVersion: 1;
  assurance: "local_estimate_requires_calibration";
  apiSurface: "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1";
  requestedModelId: string;
  serializerRevision: typeof PROVIDER_REQUEST_SERIALIZER_REVISION_V1;
  tokenizerRevision: string;
  tokenizerMode: "model_mapped_tiktoken" | "cross_provider_proxy_tiktoken";
  modalities: ["text"];
  inputTokenEstimate: number;
  requestPayloadDigest: string;
};

export type LocalProviderTokenEstimateResultV1 =
  | { ok: true; estimate: LocalProviderTokenEstimateV1 }
  | { ok: false; reason: "INPUT_INVALID" | "REQUEST_BODY_INVALID" | "NON_CANONICAL_PAYLOAD" | "TOKENIZER_UNSUPPORTED" | "TOKENIZATION_FAILED" | "MODALITY_UNSUPPORTED" };

/**
 * Return true when a request contains a payload shape whose token cost is not
 * covered by the current text-only local estimator. We deliberately do not
 * guess image/audio/video/tool/structured-output token cost from serialized
 * JSON bytes; callers must treat context fit as unknown and fail closed.
 */
function containsUnsupportedModality(body: Record<string, unknown>): boolean {
  const unsupportedTopLevelKeys = new Set([
    "tools", "tool_choice", "functions", "function_call", "response_format",
    "modalities", "audio", "image", "video", "input_audio", "input_image",
  ]);
  if (Object.keys(body).some((key) => unsupportedTopLevelKeys.has(key))) return true;
  if (body.system !== undefined && typeof body.system !== "string") return true;
  const messages = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  return messages.some((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const message = item as Record<string, unknown>;
    return typeof message.content !== "string"
      || Object.keys(message).some((key) => key !== "role" && key !== "content");
  });
}

function tokenizerFor(
  apiSurface: LocalProviderTokenEstimateV1["apiSurface"],
  requestedModelId: string,
): { tokenizer: Tiktoken; revision: string; mode: LocalProviderTokenEstimateV1["tokenizerMode"] } | null {
  const hasPinnedModelMap = apiSurface === "openai_chat_completions_sse_v1"
    && Object.hasOwn(openAiModelEncodings, requestedModelId);
  const mode: LocalProviderTokenEstimateV1["tokenizerMode"] = hasPinnedModelMap
    ? "model_mapped_tiktoken"
    : "cross_provider_proxy_tiktoken";
  // Keep proxy tokenizers shared so provider-controlled model IDs cannot grow
  // the process cache. Every proxy result still needs exact-route empirical
  // calibration before it can authorize a dispatch.
  const cacheKey = mode === "cross_provider_proxy_tiktoken"
    ? "cross_provider_proxy_tiktoken:cl100k_base"
    : `${mode}:${requestedModelId}`;
  const cached = estimators.get(cacheKey);
  if (cached) return { tokenizer: cached, revision: `tiktoken-1.0.22:${cached.name ?? "unknown"}:${mode}`, mode };
  try {
    const encodingName = mode === "model_mapped_tiktoken"
      ? openAiModelEncodings[requestedModelId]!
      : "cl100k_base";
    const tokenizer = get_encoding(encodingName as Parameters<typeof get_encoding>[0]);
    estimators.set(cacheKey, tokenizer);
    return { tokenizer, revision: `tiktoken-1.0.22:${tokenizer.name ?? "unknown"}:${mode}`, mode };
  } catch {
    return null;
  }
}

/** Resolve the pinned local tokenizer identity without needing future prompt text. */
export function resolveLocalProviderTokenizerProfileV1(inputValue: {
  apiSurface: unknown;
  requestedModelId: unknown;
}):
  | { ok: true; apiSurface: LocalProviderTokenEstimateV1["apiSurface"]; requestedModelId: string;
      serializerRevision: typeof PROVIDER_REQUEST_SERIALIZER_REVISION_V1;
      tokenizerRevision: string; tokenizerMode: LocalProviderTokenEstimateV1["tokenizerMode"] }
  | { ok: false; reason: "INPUT_INVALID" | "TOKENIZER_UNSUPPORTED" } {
  const apiSurface = z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1", "groq_chat_completions_json_v1"]).safeParse(inputValue.apiSurface);
  const requestedModelId = ModelId.safeParse(inputValue.requestedModelId);
  if (!apiSurface.success || !requestedModelId.success) return { ok: false, reason: "INPUT_INVALID" };
  const profile = tokenizerFor(apiSurface.data, requestedModelId.data);
  if (!profile) return { ok: false, reason: "TOKENIZER_UNSUPPORTED" };
  return {
    ok: true,
    apiSurface: apiSurface.data,
    requestedModelId: requestedModelId.data,
    serializerRevision: PROVIDER_REQUEST_SERIALIZER_REVISION_V1,
    tokenizerRevision: profile.revision,
    tokenizerMode: profile.mode,
  };
}

/**
 * Count a canonical, text-only provider request locally. This intentionally
 * has no network or provider-count API path. Multimodal and structured request
 * shapes return MODALITY_UNSUPPORTED so callers cannot treat a text estimate as
 * a context-fit bound. For supported requests, the whole serialized body is
 * tokenized, so role/framing JSON is represented approximately; provider usage
 * observations and conservative context margins are still required.
 */
export function estimateProviderInputTokensLocallyV1(inputValue: unknown): LocalProviderTokenEstimateResultV1 {
  if (!inputValue || typeof inputValue !== "object" || Array.isArray(inputValue)) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const input = inputValue as { apiSurface?: unknown; requestedModelId?: unknown; requestPayloadBytes?: unknown };
  const apiSurface = z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1", "groq_chat_completions_json_v1"]).safeParse(input.apiSurface);
  const model = ModelId.safeParse(input.requestedModelId);
  if (!apiSurface.success || !model.success || !(input.requestPayloadBytes instanceof Uint8Array)
    || input.requestPayloadBytes.byteLength === 0 || input.requestPayloadBytes.byteLength > PROVIDER_REQUEST_MAX_BYTES_V1) {
    return { ok: false, reason: "INPUT_INVALID" };
  }

  let body: unknown;
  let serialized: string;
  try {
    serialized = new TextDecoder("utf-8", { fatal: true }).decode(input.requestPayloadBytes);
    body = JSON.parse(serialized) as unknown;
  } catch {
    return { ok: false, reason: "REQUEST_BODY_INVALID" };
  }
  if (canonicalJson(body) !== serialized) return { ok: false, reason: "NON_CANONICAL_PAYLOAD" };
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, reason: "REQUEST_BODY_INVALID" };
  const bodyRecord = body as Record<string, unknown>;
  if (containsUnsupportedModality(bodyRecord)) return { ok: false, reason: "MODALITY_UNSUPPORTED" };
  const reservedOutputTokens = apiSurface.data === "openai_chat_completions_sse_v1" || apiSurface.data === "openrouter_chat_completions_sse_v1" || apiSurface.data === "groq_chat_completions_json_v1"
    ? bodyRecord.max_completion_tokens
    : apiSurface.data === "xai_responses_sse_v1" ? bodyRecord.max_output_tokens : bodyRecord.max_tokens;
  if (!validateProviderRequestBodyV1(apiSurface.data, body, model.data, Number(reservedOutputTokens))) {
    // The current contract accepts text only; image, audio, tools and other
    // structured payloads cannot pass this validation and fail closed.
    return { ok: false, reason: "REQUEST_BODY_INVALID" };
  }

  const profile = tokenizerFor(apiSurface.data, model.data);
  if (!profile) return { ok: false, reason: "TOKENIZER_UNSUPPORTED" };
  try {
    const inputTokenEstimate = profile.tokenizer.encode_ordinary(serialized).length;
    if (!Number.isSafeInteger(inputTokenEstimate) || inputTokenEstimate < 0 || inputTokenEstimate > 2_147_483_647) {
      return { ok: false, reason: "TOKENIZATION_FAILED" };
    }
    return {
      ok: true,
      estimate: {
        schemaVersion: 1,
        assurance: "local_estimate_requires_calibration",
        apiSurface: apiSurface.data,
        requestedModelId: model.data,
        serializerRevision: PROVIDER_REQUEST_SERIALIZER_REVISION_V1,
        tokenizerRevision: profile.revision,
        tokenizerMode: profile.mode,
        modalities: ["text"],
        inputTokenEstimate,
        requestPayloadDigest: createHash("sha256").update(input.requestPayloadBytes).digest("hex"),
      },
    };
  } catch {
    return { ok: false, reason: "TOKENIZATION_FAILED" };
  }
}
