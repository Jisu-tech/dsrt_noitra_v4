import {
  ExecutionProviderObservationV1,
  type ExecutionProviderObservation,
} from "@noitra/contracts/v1";
import type { SseRecordV1 } from "./sse.js";

export type ChatCompletionsSseAdapterErrorV1 =
  | "ATTEMPT_ID_INVALID"
  | "RECORD_AFTER_TERMINAL"
  | "EVENT_UNSUPPORTED"
  | "PAYLOAD_INVALID"
  | "CHOICES_UNSUPPORTED"
  | "TOOL_CALL_UNSUPPORTED"
  | "USAGE_INVALID"
  | "SEQUENCE_EXHAUSTED"
  | "STREAM_ENDED_WITHOUT_DONE";

export type ChatCompletionsSseAdapterResultV1 =
  | { ok: true; observations: ExecutionProviderObservation[]; terminal: boolean }
  | { ok: false; error: ChatCompletionsSseAdapterErrorV1 };

type Finish = "complete" | "length" | "refusal" | "tool_request" | "error";

const Uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function nonnegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Converts strict OpenAI-compatible Chat Completions SSE records into validated observations.
 * This adapter performs no HTTP requests and never accepts an endpoint, credential, or model route.
 * The caller must still enforce the pinned execution proof, send permit, egress policy and stream limits.
 */
export class OpenAiChatCompletionsSseAdapterV1 {
  private sequence = 0;
  private opened = false;
  private done = false;
  private finish: Finish | undefined;
  private observedModel: string | undefined;
  private remoteRequestId: string | undefined;
  private readonly attemptId: string;
  private sawUsage = false;

  constructor(attemptId: string, private readonly now: () => string = () => new Date().toISOString(),
    private readonly profile: "openai" | "mistral" | "openrouter" = "openai") {
    this.attemptId = attemptId;
  }

  consume(record: SseRecordV1): ChatCompletionsSseAdapterResultV1 {
    const before = { sequence: this.sequence, opened: this.opened, done: this.done, finish: this.finish, observedModel: this.observedModel, remoteRequestId: this.remoteRequestId, sawUsage: this.sawUsage };
    const result = this.processRecord(record);
    if (!result.ok) {
      this.sequence = before.sequence;
      this.opened = before.opened;
      this.done = before.done;
      this.finish = before.finish;
      this.observedModel = before.observedModel;
      this.remoteRequestId = before.remoteRequestId;
      this.sawUsage = before.sawUsage;
    }
    return result;
  }

  private processRecord(record: SseRecordV1): ChatCompletionsSseAdapterResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    if (this.done) return { ok: false, error: "RECORD_AFTER_TERMINAL" };
    if (record.event !== "message" && record.event !== "error") return { ok: false, error: "EVENT_UNSUPPORTED" };

    if (record.data === "[DONE]") {
      if (record.event === "error") return { ok: false, error: "PAYLOAD_INVALID" };
      if (!this.opened || this.finish === undefined || this.profile === "mistral" && !this.sawUsage) return { ok: false, error: "PAYLOAD_INVALID" };
      if (this.sequence >= 2_147_483_647) return { ok: false, error: "SEQUENCE_EXHAUSTED" };
      const frame = { kind: "terminal", finish: this.finish, ...(this.observedModel === undefined ? {} : { observedModel: this.observedModel }) } as const;
      const observation = this.observation(frame);
      if (!observation) return { ok: false, error: "PAYLOAD_INVALID" };
      this.done = true;
      return { ok: true, observations: [observation], terminal: true };
    }

    let payload: unknown;
    try { payload = JSON.parse(record.data); }
    catch { return { ok: false, error: "PAYLOAD_INVALID" }; }
    if (!isRecord(payload)) return { ok: false, error: "PAYLOAD_INVALID" };

    if (record.event === "error" || Object.hasOwn(payload, "error")) {
      if (this.sequence >= 2_147_483_647) return { ok: false, error: "SEQUENCE_EXHAUSTED" };
      const observation = this.observation({ kind: "fault", code: "PROVIDER_STREAM_ERROR", retryClass: "ambiguous" });
      if (!observation) return { ok: false, error: "PAYLOAD_INVALID" };
      this.done = true;
      return { ok: true, observations: [observation], terminal: true };
    }

    const observations: ExecutionProviderObservation[] = [];
    if (Object.hasOwn(payload, "model") && boundedString(payload.model, 512) === undefined) return { ok: false, error: "PAYLOAD_INVALID" };
    if (Object.hasOwn(payload, "id") && boundedString(payload.id, 512) === undefined) return { ok: false, error: "PAYLOAD_INVALID" };
    const frameModel = boundedString(payload.model, 512);
    const frameRequestId = boundedString(payload.id, 512);
    if (this.profile === "mistral" && frameModel === undefined) return { ok: false, error: "PAYLOAD_INVALID" };
    if (this.opened && frameRequestId !== undefined && frameRequestId !== this.remoteRequestId) return { ok: false, error: "PAYLOAD_INVALID" };
    if (frameModel !== undefined) this.observedModel = frameModel;
    if (!this.opened) {
      const remoteRequestId = frameRequestId;
      this.remoteRequestId = remoteRequestId;
      const opened = this.observation({
        kind: "opened",
        ...(remoteRequestId === undefined ? {} : { remoteRequestId }),
        ...(frameModel === undefined ? {} : { observedModel: frameModel }),
      });
      if (!opened) return { ok: false, error: "PAYLOAD_INVALID" };
      observations.push(opened);
      this.opened = true;
    }

    const choicesValue = payload.choices;
    if (this.profile === "mistral" && this.sawUsage && Array.isArray(choicesValue) && choicesValue.length > 0) {
      return { ok: false, error: "USAGE_INVALID" };
    }
    if (choicesValue !== undefined) {
      if (!Array.isArray(choicesValue) || choicesValue.length > 1) return { ok: false, error: "CHOICES_UNSUPPORTED" };
      const choice = choicesValue[0];
      if (choice !== undefined) {
        if (!isRecord(choice)) return { ok: false, error: "PAYLOAD_INVALID" };
        const index = nonnegativeSafeInteger(choice.index);
        if (index !== 0) return { ok: false, error: "CHOICES_UNSUPPORTED" };
        const delta = choice.delta;
        if (delta !== undefined) {
          if (!isRecord(delta)) return { ok: false, error: "PAYLOAD_INVALID" };
          if (this.profile === "mistral"
            && (Object.hasOwn(delta, "reasoning") || Object.hasOwn(delta, "thinking") || Object.hasOwn(delta, "reasoning_content"))) {
            return { ok: false, error: "PAYLOAD_INVALID" };
          }
          if (delta.tool_calls !== undefined || delta.function_call !== undefined) return { ok: false, error: "TOOL_CALL_UNSUPPORTED" };
          if (delta.content !== undefined && delta.content !== null) {
            const content = boundedStringAllowEmpty(delta.content);
            if (content === null) return { ok: false, error: "PAYLOAD_INVALID" };
            if (content.length > 0) {
              const text = this.observation({ kind: "delta", itemId: "assistant_message", index: 0, text: content });
              if (!text) return { ok: false, error: "PAYLOAD_INVALID" };
              observations.push(text);
            }
          }
          if (delta.refusal !== undefined && delta.refusal !== null) {
            const refusal = boundedStringAllowEmpty(delta.refusal);
            if (refusal === null) return { ok: false, error: "PAYLOAD_INVALID" };
            if (refusal.length > 0) {
              const text = this.observation({ kind: "delta", itemId: "assistant_refusal", index: 1, text: refusal });
              if (!text) return { ok: false, error: "PAYLOAD_INVALID" };
              observations.push(text);
            }
          }
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          const finish = mapFinish(choice.finish_reason, this.profile);
          if (!finish) return { ok: false, error: "PAYLOAD_INVALID" };
          if (this.finish !== undefined && this.finish !== finish) return { ok: false, error: "PAYLOAD_INVALID" };
          this.finish = finish;
        }
      }
    }

    if (payload.usage !== undefined && payload.usage !== null) {
      if (this.profile === "mistral") {
        if (!isRecord(payload.usage)) return { ok: false, error: "USAGE_INVALID" };
        const promptTokens = nonnegativeSafeInteger(payload.usage.prompt_tokens);
        const completionTokens = nonnegativeSafeInteger(payload.usage.completion_tokens);
        const totalTokens = nonnegativeSafeInteger(payload.usage.total_tokens);
        if (promptTokens === undefined || completionTokens === undefined || totalTokens !== promptTokens + completionTokens
          || this.sawUsage || Array.isArray(payload.choices) && payload.choices.length !== 0) return { ok: false, error: "USAGE_INVALID" };
        this.sawUsage = true;
      } else if (this.sawUsage) return { ok: false, error: "USAGE_INVALID" };
      const quantities = usageQuantities(payload.usage, this.sequence + observations.length + 1);
      if (!quantities) return { ok: false, error: "USAGE_INVALID" };
      const usage = this.observation({ kind: "usage", categories: quantities, aggregation: "snapshot" });
      if (!usage) return { ok: false, error: "PAYLOAD_INVALID" };
      observations.push(usage);
    }

    if (observations.length === 0) return { ok: true, observations: [], terminal: false };
    return { ok: true, observations, terminal: false };
  }

  /** A clean HTTP EOF is still incomplete unless the protocol's explicit [DONE] marker arrived. */
  finishStream(): ChatCompletionsSseAdapterResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    if (this.done) return { ok: true, observations: [], terminal: true };
    return { ok: false, error: "STREAM_ENDED_WITHOUT_DONE" };
  }

  private observation(frame: unknown): ExecutionProviderObservation | null {
    if (this.sequence >= 2_147_483_647) return null;
    const parsed = ExecutionProviderObservationV1.safeParse({
      schemaVersion: 1,
      attemptId: this.attemptId,
      sequence: this.sequence + 1,
      observedAtUtc: this.now(),
      frame,
    });
    if (!parsed.success) return null;
    this.sequence += 1;
    return parsed.data;
  }
}

function boundedStringAllowEmpty(value: unknown): string | null {
  return typeof value === "string" && new TextEncoder().encode(value).byteLength <= 65_536 ? value : null;
}

function mapFinish(value: unknown, profile: "openai" | "mistral" | "openrouter"): Finish | undefined {
  switch (value) {
    case "stop": return "complete";
    case "length": return "length";
    case "model_length": return profile === "mistral" ? "length" : undefined;
    case "error": return profile === "mistral" ? "error" : undefined;
    case "content_filter": return "refusal";
    case "tool_calls":
    case "function_call": return "tool_request";
    default: return undefined;
  }
}

function usageQuantities(value: unknown, sequence: number) {
  if (!isRecord(value) || sequence > 2_147_483_647) return null;
  const prompt = nonnegativeSafeInteger(value.prompt_tokens);
  const completion = nonnegativeSafeInteger(value.completion_tokens);
  if (prompt === undefined || completion === undefined) return null;
  const promptDetails = value.prompt_tokens_details;
  const completionDetails = value.completion_tokens_details;
  if ((promptDetails !== undefined && promptDetails !== null && !isRecord(promptDetails))
    || (completionDetails !== undefined && completionDetails !== null && !isRecord(completionDetails))) return null;
  const cached = isRecord(promptDetails) && Object.hasOwn(promptDetails, "cached_tokens")
    ? nonnegativeSafeInteger(promptDetails.cached_tokens) : 0;
  const reasoning = isRecord(completionDetails) && Object.hasOwn(completionDetails, "reasoning_tokens")
    ? nonnegativeSafeInteger(completionDetails.reasoning_tokens) : 0;
  if (cached === undefined || reasoning === undefined || cached > prompt || reasoning > completion) return null;

  // Split provider-reported subsets from their totals so tariff conversion can price each unit once.
  const quantities = [
    { observationKey: "chat_completions_prompt_tokens", providerCategory: "prompt_tokens", canonicalCategory: "input_tokens", unit: "token", scope: "request_input", amount: String(prompt - cached), sequence },
    { observationKey: "chat_completions_completion_tokens", providerCategory: "completion_tokens", canonicalCategory: "output_tokens", unit: "token", scope: "request_output", amount: String(completion - reasoning), sequence },
    ...(isRecord(promptDetails) && Object.hasOwn(promptDetails, "cached_tokens") ? [{
      observationKey: "chat_completions_cached_prompt_tokens", providerCategory: "prompt_tokens_details.cached_tokens",
      canonicalCategory: "cached_input_tokens", unit: "token", scope: "request_input", amount: String(cached), sequence,
    }] : []),
    ...(isRecord(completionDetails) && Object.hasOwn(completionDetails, "reasoning_tokens") ? [{
      observationKey: "chat_completions_reasoning_tokens", providerCategory: "completion_tokens_details.reasoning_tokens",
      canonicalCategory: "reasoning_tokens", unit: "token", scope: "request_output", amount: String(reasoning), sequence,
    }] : []),
  ];
  const parsed = ExecutionProviderObservationV1.shape.frame.safeParse({ kind: "usage", categories: quantities, aggregation: "snapshot" });
  return parsed.success && parsed.data.kind === "usage" ? parsed.data.categories : null;
}
