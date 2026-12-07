import {
  ExecutionProviderObservationV1,
  type ExecutionProviderObservation,
} from "@noitra/contracts/v1";

export type GroqChatCompletionsJsonAdapterResultV1 =
  | { ok: true; observations: ExecutionProviderObservation[] }
  | { ok: false; error: "ATTEMPT_ID_INVALID" | "RESPONSE_INVALID" | "USAGE_INVALID" | "OUTPUT_TOO_LARGE" };

const Uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const Identifier = /^[^\u0000-\u001f\u007f]{1,512}$/u;
const MAX_OUTPUT_BYTES = 2_097_152;
const MAX_OBSERVATIONS = 260;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegativeSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function validText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isFinite(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

function splitUtf8(text: string): string[] | null {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const bytes = encoder.encode(text);
  if (bytes.byteLength > MAX_OUTPUT_BYTES) return null;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength;) {
    let end = Math.min(offset + 65_536, bytes.byteLength);
    while (end > offset) {
      try {
        parts.push(decoder.decode(bytes.subarray(offset, end)));
        break;
      } catch {
        end -= 1;
      }
    }
    if (end === offset) return null;
    offset = end;
  }
  return parts;
}

/**
 * Converts one bounded, non-streaming Groq Chat Completions JSON response into
 * the same content-free observations consumed by the execution reducer. This
 * parser does not perform HTTP, authenticate a route, or grant send authority.
 */
export function parseGroqChatCompletionsJsonV1(input: {
  attemptId: string;
  requestedModelId: string;
  value: unknown;
  now?: () => string;
}): GroqChatCompletionsJsonAdapterResultV1 {
  if (!Uuid.test(input.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
  if (!Identifier.test(input.requestedModelId) || !record(input.value)) return { ok: false, error: "RESPONSE_INVALID" };
  const response = input.value;
  const firstChoice = Array.isArray(response.choices) ? response.choices[0] : undefined;
  if (response.object !== "chat.completion" || typeof response.id !== "string" || !Identifier.test(response.id)
    || typeof response.model !== "string" || !Identifier.test(response.model)
    || !Array.isArray(response.choices) || response.choices.length !== 1 || !record(firstChoice)
    || firstChoice.index !== 0 || response.usage_breakdown !== undefined) {
    return { ok: false, error: "RESPONSE_INVALID" };
  }

  const choice = firstChoice;
  const messageValue = choice.message;
  if (!record(messageValue)) return { ok: false, error: "RESPONSE_INVALID" };
  const message = messageValue;
  if (message.role !== "assistant" || Object.keys(message).some((key) => !["role", "content", "refusal"].includes(key))) {
    return { ok: false, error: "RESPONSE_INVALID" };
  }
  const finish = choice.finish_reason === "stop" ? "complete"
    : choice.finish_reason === "length" ? "length"
      : choice.finish_reason === "content_filter" ? "refusal" : null;
  if (finish === null) return { ok: false, error: "RESPONSE_INVALID" };

  const content = message.content === null ? "" : message.content;
  const refusal = message.refusal === undefined || message.refusal === null ? "" : message.refusal;
  if (!validText(content) || !validText(refusal) || content.length > 0 && refusal.length > 0
    || content.length === 0 && refusal.length === 0
    || finish === "refusal" && refusal.length === 0
    || finish !== "refusal" && refusal.length > 0) return { ok: false, error: "RESPONSE_INVALID" };
  const text = content || refusal;
  const textParts = splitUtf8(text);
  if (textParts === null) return { ok: false, error: "OUTPUT_TOO_LARGE" };

  if (!record(response.usage)) return { ok: false, error: "USAGE_INVALID" };
  const usage = response.usage;
  const promptTokens = nonnegativeSafeInteger(usage.prompt_tokens);
  const completionTokens = nonnegativeSafeInteger(usage.completion_tokens);
  const totalTokens = nonnegativeSafeInteger(usage.total_tokens);
  if (promptTokens === null || completionTokens === null || totalTokens !== promptTokens + completionTokens) {
    return { ok: false, error: "USAGE_INVALID" };
  }
  const promptDetails = usage.prompt_tokens_details;
  const completionDetails = usage.completion_tokens_details;
  if ((promptDetails !== undefined && promptDetails !== null && !record(promptDetails))
    || (completionDetails !== undefined && completionDetails !== null && !record(completionDetails))) {
    return { ok: false, error: "USAGE_INVALID" };
  }
  const cachedTokens = record(promptDetails) && Object.hasOwn(promptDetails, "cached_tokens")
    ? nonnegativeSafeInteger(promptDetails.cached_tokens) : 0;
  const reasoningTokens = record(completionDetails) && Object.hasOwn(completionDetails, "reasoning_tokens")
    ? nonnegativeSafeInteger(completionDetails.reasoning_tokens) : 0;
  if (cachedTokens === null || reasoningTokens === null || cachedTokens > promptTokens || reasoningTokens > completionTokens) {
    return { ok: false, error: "USAGE_INVALID" };
  }

  const usageSequence = textParts.length + 2;
  const quantities = [
    { observationKey: "groq_prompt_tokens", providerCategory: "prompt_tokens", canonicalCategory: "input_tokens", unit: "token" as const, scope: "request_input", amount: String(promptTokens - cachedTokens), sequence: usageSequence },
    { observationKey: "groq_completion_tokens", providerCategory: "completion_tokens", canonicalCategory: "output_tokens", unit: "token" as const, scope: "request_output", amount: String(completionTokens - reasoningTokens), sequence: usageSequence },
    ...(record(promptDetails) && Object.hasOwn(promptDetails, "cached_tokens") ? [{
      observationKey: "groq_cached_prompt_tokens", providerCategory: "prompt_tokens_details.cached_tokens", canonicalCategory: "cached_input_tokens", unit: "token" as const, scope: "request_input", amount: String(cachedTokens), sequence: usageSequence,
    }] : []),
    ...(record(completionDetails) && Object.hasOwn(completionDetails, "reasoning_tokens") ? [{
      observationKey: "groq_reasoning_tokens", providerCategory: "completion_tokens_details.reasoning_tokens", canonicalCategory: "reasoning_tokens", unit: "token" as const, scope: "request_output", amount: String(reasoningTokens), sequence: usageSequence,
    }] : []),
  ];

  const now = input.now ?? (() => new Date().toISOString());
  const observation = (sequence: number, frame: unknown): ExecutionProviderObservation | null => {
    const parsed = ExecutionProviderObservationV1.safeParse({
      schemaVersion: 1, attemptId: input.attemptId, sequence, observedAtUtc: now(), frame,
    });
    return parsed.success ? parsed.data : null;
  };
  const requestId = record(response.x_groq) && typeof response.x_groq.id === "string" && Identifier.test(response.x_groq.id)
    ? response.x_groq.id : response.id;
  const observations: ExecutionProviderObservation[] = [];
  const opened = observation(1, { kind: "opened", remoteRequestId: requestId, observedModel: response.model });
  if (!opened) return { ok: false, error: "RESPONSE_INVALID" };
  observations.push(opened);
  for (const [index, part] of textParts.entries()) {
    const delta = observation(index + 2, { kind: "delta", itemId: content ? "assistant_message" : "assistant_refusal", index: content ? 0 : 1, text: part });
    if (!delta) return { ok: false, error: "RESPONSE_INVALID" };
    observations.push(delta);
  }
  const usageObservation = observation(observations.length + 1, { kind: "usage", categories: quantities, aggregation: "snapshot" });
  if (!usageObservation) return { ok: false, error: "USAGE_INVALID" };
  observations.push(usageObservation);
  const terminal = observation(observations.length + 1, { kind: "terminal", finish, observedModel: response.model });
  if (!terminal) return { ok: false, error: "RESPONSE_INVALID" };
  observations.push(terminal);
  if (observations.length > MAX_OBSERVATIONS) return { ok: false, error: "OUTPUT_TOO_LARGE" };
  return { ok: true, observations };
}
