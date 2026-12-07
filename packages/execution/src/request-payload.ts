import { canonicalJson } from "@noitra/admission";
import { createHash } from "node:crypto";
import { z } from "zod";

export const PROVIDER_REQUEST_SERIALIZER_REVISION_V1 = "noitra-provider-request-json-c14n-v1" as const;
export const PROVIDER_REQUEST_MAX_BYTES_V1 = 5_242_880;

function hasWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isFinite(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const ProviderTextV1 = z.string().min(1).max(1_048_576)
  .refine(hasWellFormedUtf16, "Text must contain well-formed UTF-16.");
const Id = z.string().min(1).max(512)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value) && hasWellFormedUtf16(value));
const MessageV1 = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: ProviderTextV1,
});
const OpenAiMessageV1 = z.strictObject({
  role: z.enum(["system", "user", "assistant"]),
  content: ProviderTextV1,
});
const OpenAiRequestBodyV1 = z.strictObject({
  model: Id,
  messages: z.array(OpenAiMessageV1).min(1).max(129),
  max_completion_tokens: z.number().int().min(1).max(2_147_483_647),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
});
const GroqChatCompletionsJsonRequestBodyV1 = z.strictObject({
  model: Id,
  messages: z.array(OpenAiMessageV1).min(1).max(129),
  max_completion_tokens: z.number().int().min(1).max(2_147_483_647),
  stream: z.literal(false),
});
const OpenRouterRequestBodyV1 = z.strictObject({
  model: Id,
  messages: z.array(OpenAiMessageV1).min(1).max(129),
  max_completion_tokens: z.number().int().min(1).max(2_147_483_647),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
});
const FireworksRequestBodyV1 = z.strictObject({
  model: Id,
  messages: z.array(OpenAiMessageV1).min(1).max(129),
  max_tokens: z.number().int().min(1).max(2_147_483_647),
  context_length_exceeded_behavior: z.literal("error"),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
});
const AnthropicRequestBodyV1 = z.strictObject({
  model: Id,
  system: ProviderTextV1.optional(),
  messages: z.array(MessageV1).min(1).max(128),
  max_tokens: z.number().int().min(1).max(2_147_483_647),
  stream: z.literal(true),
});
const XaiInputMessageV1 = z.strictObject({
  role: z.enum(["system", "user", "assistant"]),
  content: ProviderTextV1,
});
const XaiResponsesRequestBodyV1 = z.strictObject({
  model: Id,
  input: z.array(XaiInputMessageV1).min(1).max(129),
  max_output_tokens: z.number().int().min(1).max(2_147_483_647),
  stream: z.literal(true),
  store: z.literal(false),
  truncation: z.literal("disabled"),
});
const CohereChatV2RequestBodyV1 = z.strictObject({
  model: Id,
  messages: z.array(OpenAiMessageV1).min(1).max(129),
  max_tokens: z.number().int().min(1).max(2_147_483_647),
  stream: z.literal(true),
});
const MistralChatCompletionsRequestBodyV1 = z.strictObject({
  model: Id,
  messages: z.array(OpenAiMessageV1).min(1).max(129),
  max_tokens: z.number().int().min(1).max(2_147_483_647),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
});

/** Text-only prompt output from a trusted renderer. No executable tools or provider options cross this boundary. */
export const ProviderTextPromptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  systemText: ProviderTextV1.nullable(),
  messages: z.array(MessageV1).min(1).max(128),
});

const ProviderRequestInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  apiSurface: z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1", "groq_chat_completions_json_v1"]),
  requestedModelId: Id,
  reservedOutputTokens: z.number().int().min(1).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  maxRequestPayloadBytes: z.number().int().min(1).max(PROVIDER_REQUEST_MAX_BYTES_V1),
  prompt: ProviderTextPromptV1,
});

export type ProviderTextPrompt = z.infer<typeof ProviderTextPromptV1>;
export type ProviderRequestPayloadResultV1 =
  | { ok: true; bytes: Uint8Array; sha256: string; byteLength: number }
  | { ok: false; reason: "REQUEST_INPUT_INVALID" | "MESSAGE_TURN_ORDER_INVALID" | "OUTPUT_LIMIT_INVALID" | "REQUEST_PAYLOAD_TOO_LARGE" };

/** Independently validate exact provider JSON shape and its proof-pinned model/output budget. */
export function validateProviderRequestBodyV1(
  apiSurface: "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1",
  value: unknown,
  requestedModelId: string,
  reservedOutputTokens: number,
): boolean {
  if (apiSurface === "openai_chat_completions_sse_v1") {
    const parsed = OpenAiRequestBodyV1.safeParse(value);
    if (!parsed.success || parsed.data.model !== requestedModelId || parsed.data.max_completion_tokens !== reservedOutputTokens) return false;
    const messages = parsed.data.messages;
    const systemMessages = messages.filter((message) => message.role === "system");
    const conversation = messages.filter((message): message is z.infer<typeof MessageV1> => message.role !== "system");
    return systemMessages.length <= 1 && (!systemMessages.length || messages[0]?.role === "system")
      && validTurnOrder(conversation);
  }
  if (apiSurface === "groq_chat_completions_json_v1") {
    const parsed = GroqChatCompletionsJsonRequestBodyV1.safeParse(value);
    if (!parsed.success || parsed.data.model !== requestedModelId || parsed.data.max_completion_tokens !== reservedOutputTokens) return false;
    const messages = parsed.data.messages;
    const systemMessages = messages.filter((message) => message.role === "system");
    const conversation = messages.filter((message): message is z.infer<typeof MessageV1> => message.role !== "system");
    return systemMessages.length <= 1 && (!systemMessages.length || messages[0]?.role === "system")
      && validTurnOrder(conversation);
  }
  if (apiSurface === "openrouter_chat_completions_sse_v1") {
    const parsed = OpenRouterRequestBodyV1.safeParse(value);
    if (!parsed.success || parsed.data.model !== requestedModelId || parsed.data.max_completion_tokens !== reservedOutputTokens) return false;
    const messages = parsed.data.messages;
    const systemMessages = messages.filter((message) => message.role === "system");
    const conversation = messages.filter((message): message is z.infer<typeof MessageV1> => message.role !== "system");
    return systemMessages.length <= 1 && (!systemMessages.length || messages[0]?.role === "system")
      && validTurnOrder(conversation);
  }
  if (apiSurface === "fireworks_chat_completions_sse_v1") {
    const parsed = FireworksRequestBodyV1.safeParse(value);
    if (!parsed.success || parsed.data.model !== requestedModelId || parsed.data.max_tokens !== reservedOutputTokens) return false;
    const messages = parsed.data.messages;
    const systemMessages = messages.filter((message) => message.role === "system");
    const conversation = messages.filter((message): message is z.infer<typeof MessageV1> => message.role !== "system");
    return systemMessages.length <= 1 && (!systemMessages.length || messages[0]?.role === "system")
      && validTurnOrder(conversation);
  }
  if (apiSurface === "xai_responses_sse_v1") {
    const parsed = XaiResponsesRequestBodyV1.safeParse(value);
    if (!parsed.success || parsed.data.model !== requestedModelId || parsed.data.max_output_tokens !== reservedOutputTokens) return false;
    const systemMessages = parsed.data.input.filter((message) => message.role === "system");
    const conversation = parsed.data.input.filter((message): message is z.infer<typeof MessageV1> => message.role !== "system");
    return systemMessages.length <= 1 && (!systemMessages.length || parsed.data.input[0]?.role === "system")
      && validTurnOrder(conversation);
  }
  if (apiSurface === "cohere_chat_v2_sse_v1") {
    const parsed = CohereChatV2RequestBodyV1.safeParse(value);
    if (!parsed.success || parsed.data.model !== requestedModelId || parsed.data.max_tokens !== reservedOutputTokens) return false;
    const systemMessages = parsed.data.messages.filter((message) => message.role === "system");
    const conversation = parsed.data.messages.filter((message): message is z.infer<typeof MessageV1> => message.role !== "system");
    return systemMessages.length <= 1 && (!systemMessages.length || parsed.data.messages[0]?.role === "system")
      && validTurnOrder(conversation);
  }
  if (apiSurface === "mistral_chat_completions_sse_v1") {
    const parsed = MistralChatCompletionsRequestBodyV1.safeParse(value);
    if (!parsed.success || parsed.data.model !== requestedModelId || parsed.data.max_tokens !== reservedOutputTokens) return false;
    const systemMessages = parsed.data.messages.filter((message) => message.role === "system");
    const conversation = parsed.data.messages.filter((message): message is z.infer<typeof MessageV1> => message.role !== "system");
    return systemMessages.length <= 1 && (!systemMessages.length || parsed.data.messages[0]?.role === "system")
      && validTurnOrder(conversation);
  }
  const parsed = AnthropicRequestBodyV1.safeParse(value);
  return parsed.success && parsed.data.model === requestedModelId
    && parsed.data.max_tokens === reservedOutputTokens && validTurnOrder(parsed.data.messages);
}

function validTurnOrder(messages: readonly z.infer<typeof MessageV1>[]): boolean {
  return messages.length > 0 && messages[0]?.role === "user" && messages[messages.length - 1]?.role === "user"
    && messages.every((message, index) => index === 0 || message.role !== messages[index - 1]?.role || message.role !== "assistant");
}

/**
 * Serialize one already-rendered text prompt into a canonical provider request body.
 * The builder intentionally has no network, route, credential, storage, or policy access.
 * Model and limits must come from the bound request proof; the renderer owns all prompt text.
 */
export function buildProviderRequestPayloadV1(inputValue: unknown): ProviderRequestPayloadResultV1 {
  const parsed = ProviderRequestInputV1.safeParse(inputValue);
  if (!parsed.success) {
    const raw = inputValue && typeof inputValue === "object" ? inputValue as Record<string, unknown> : {};
    return { ok: false, reason: raw.reservedOutputTokens === 0 || raw.maxOutputTokens === 0 ? "OUTPUT_LIMIT_INVALID" : "REQUEST_INPUT_INVALID" };
  }
  const input = parsed.data;
  if (input.reservedOutputTokens > input.maxOutputTokens) return { ok: false, reason: "OUTPUT_LIMIT_INVALID" };
  const messages = input.prompt.messages;
  if (!validTurnOrder(messages)) {
    return { ok: false, reason: "MESSAGE_TURN_ORDER_INVALID" };
  }
  const encoder = new TextEncoder();
  let promptBytes = input.prompt.systemText === null ? 0 : encoder.encode(input.prompt.systemText).byteLength;
  if (promptBytes > input.maxRequestPayloadBytes) return { ok: false, reason: "REQUEST_PAYLOAD_TOO_LARGE" };
  for (const message of messages) {
    promptBytes += encoder.encode(message.content).byteLength;
    if (promptBytes > input.maxRequestPayloadBytes) return { ok: false, reason: "REQUEST_PAYLOAD_TOO_LARGE" };
  }

  const body = input.apiSurface === "openai_chat_completions_sse_v1"
    ? { model: input.requestedModelId,
      messages: [...(input.prompt.systemText === null ? [] : [{ role: "system" as const, content: input.prompt.systemText }]), ...messages],
      max_completion_tokens: input.reservedOutputTokens, stream: true, stream_options: { include_usage: true } }
    : input.apiSurface === "groq_chat_completions_json_v1"
      ? { model: input.requestedModelId,
        messages: [...(input.prompt.systemText === null ? [] : [{ role: "system" as const, content: input.prompt.systemText }]), ...messages],
        max_completion_tokens: input.reservedOutputTokens, stream: false }
    : input.apiSurface === "openrouter_chat_completions_sse_v1"
      ? { model: input.requestedModelId,
        messages: [...(input.prompt.systemText === null ? [] : [{ role: "system" as const, content: input.prompt.systemText }]), ...messages],
        max_completion_tokens: input.reservedOutputTokens, stream: true, stream_options: { include_usage: true } }
    : input.apiSurface === "fireworks_chat_completions_sse_v1"
      ? { model: input.requestedModelId,
        messages: [...(input.prompt.systemText === null ? [] : [{ role: "system" as const, content: input.prompt.systemText }]), ...messages],
        max_tokens: input.reservedOutputTokens, context_length_exceeded_behavior: "error" as const,
        stream: true, stream_options: { include_usage: true } }
      : input.apiSurface === "anthropic_messages_sse_v1"
        ? { model: input.requestedModelId, ...(input.prompt.systemText === null ? {} : { system: input.prompt.systemText }),
          messages, max_tokens: input.reservedOutputTokens, stream: true }
      : input.apiSurface === "xai_responses_sse_v1" ? { model: input.requestedModelId,
          input: [...(input.prompt.systemText === null ? [] : [{ role: "system" as const, content: input.prompt.systemText }]), ...messages],
          max_output_tokens: input.reservedOutputTokens, stream: true, store: false, truncation: "disabled" as const }
      : input.apiSurface === "mistral_chat_completions_sse_v1" ? { model: input.requestedModelId,
        messages: [...(input.prompt.systemText === null ? [] : [{ role: "system" as const, content: input.prompt.systemText }]), ...messages],
        max_tokens: input.reservedOutputTokens, stream: true, stream_options: { include_usage: true } }
      : { model: input.requestedModelId,
        messages: [...(input.prompt.systemText === null ? [] : [{ role: "system" as const, content: input.prompt.systemText }]), ...messages],
        max_tokens: input.reservedOutputTokens, stream: true };
  const bytes = encoder.encode(canonicalJson(body));
  if (bytes.byteLength > input.maxRequestPayloadBytes) return { ok: false, reason: "REQUEST_PAYLOAD_TOO_LARGE" };
  const digest = createHash("sha256").update(bytes).digest("hex");
  return { ok: true, bytes, sha256: digest, byteLength: bytes.byteLength };
}
