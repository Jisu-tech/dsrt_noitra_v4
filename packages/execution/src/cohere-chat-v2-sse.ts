import { ExecutionProviderObservationV1, type ExecutionProviderObservation } from "@noitra/contracts/v1";
import type { SseRecordV1 } from "./sse.js";

export type CohereChatV2SseErrorV1 =
  | "ATTEMPT_ID_INVALID" | "EVENT_UNSUPPORTED" | "PAYLOAD_INVALID" | "STREAM_ORDER_INVALID"
  | "CONTENT_BLOCK_INVALID" | "USAGE_INVALID" | "RECORD_AFTER_TERMINAL" | "SEQUENCE_EXHAUSTED"
  | "STREAM_ENDED_WITHOUT_MESSAGE_END";

export type CohereChatV2SseResultV1 =
  | { ok: true; observations: ExecutionProviderObservation[]; terminal: boolean }
  | { ok: false; error: CohereChatV2SseErrorV1 };

const Uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type ContentBlock = { type: "text"; closed: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/**
 * Normalizes the documented Cohere Chat v2 text stream. Tool, citation, and
 * non-text events are not part of this adapter's request profile and fail
 * closed. Provider usage separates billable tokens from token counts used for
 * context-fit calibration; these are retained as distinct categories.
 */
export class CohereChatV2SseAdapterV1 {
  private sequence = 0;
  private opened = false;
  private terminal = false;
  private readonly blocks = new Map<number, ContentBlock>();
  private readonly seenIndexes = new Set<number>();

  constructor(private readonly attemptId: string, private readonly now: () => string = () => new Date().toISOString()) {}

  consume(record: SseRecordV1): CohereChatV2SseResultV1 {
    const before = { sequence: this.sequence, opened: this.opened, terminal: this.terminal,
      blocks: new Map(this.blocks), seenIndexes: new Set(this.seenIndexes) };
    const result = this.process(record);
    if (!result.ok) {
      this.sequence = before.sequence;
      this.opened = before.opened;
      this.terminal = before.terminal;
      this.blocks.clear();
      for (const [index, block] of before.blocks) this.blocks.set(index, block);
      this.seenIndexes.clear();
      for (const index of before.seenIndexes) this.seenIndexes.add(index);
    }
    return result;
  }

  finishStream(): CohereChatV2SseResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    return this.terminal
      ? { ok: true, observations: [], terminal: true }
      : { ok: false, error: "STREAM_ENDED_WITHOUT_MESSAGE_END" };
  }

  private process(record: SseRecordV1): CohereChatV2SseResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    if (this.terminal) return { ok: false, error: "RECORD_AFTER_TERMINAL" };
    if (typeof record.event !== "string" || record.event.length > 80) return { ok: false, error: "EVENT_UNSUPPORTED" };
    let payload: unknown;
    try { payload = JSON.parse(record.data); }
    catch { return { ok: false, error: "PAYLOAD_INVALID" }; }
    if (!isRecord(payload) || payload.type !== record.event) return { ok: false, error: "PAYLOAD_INVALID" };

    if (record.event === "message-start") return this.startMessage(payload);
    if (!this.opened) return { ok: false, error: "STREAM_ORDER_INVALID" };
    if (record.event === "content-start") return this.startContent(payload);
    if (record.event === "content-delta") return this.contentDelta(payload);
    if (record.event === "content-end") return this.endContent(payload);
    if (record.event === "message-end") return this.endMessage(payload);
    return { ok: false, error: "EVENT_UNSUPPORTED" };
  }

  private startMessage(payload: Record<string, unknown>): CohereChatV2SseResultV1 {
    if (this.opened || !isRecord(payload.delta) || !isRecord(payload.delta.message)
      || payload.delta.message.role !== "assistant" || !boundedString(payload.id, 512)) {
      return { ok: false, error: "STREAM_ORDER_INVALID" };
    }
    const opened = this.observation({ kind: "opened", remoteRequestId: payload.id });
    if (!opened) return { ok: false, error: "SEQUENCE_EXHAUSTED" };
    this.opened = true;
    return { ok: true, observations: [opened], terminal: false };
  }

  private startContent(payload: Record<string, unknown>): CohereChatV2SseResultV1 {
    const index = nonnegativeSafeInteger(payload.index);
    if (index === undefined || index > 1023 || this.seenIndexes.has(index) || !isRecord(payload.delta)
      || !isRecord(payload.delta.message) || !isRecord(payload.delta.message.content)
      || payload.delta.message.content.type !== "text" || payload.delta.message.content.text !== "") {
      return { ok: false, error: "CONTENT_BLOCK_INVALID" };
    }
    this.blocks.set(index, { type: "text", closed: false });
    this.seenIndexes.add(index);
    return { ok: true, observations: [], terminal: false };
  }

  private contentDelta(payload: Record<string, unknown>): CohereChatV2SseResultV1 {
    const index = nonnegativeSafeInteger(payload.index);
    if (index === undefined || this.blocks.get(index)?.closed !== false || !isRecord(payload.delta)
      || !isRecord(payload.delta.message) || !isRecord(payload.delta.message.content)) {
      return { ok: false, error: "CONTENT_BLOCK_INVALID" };
    }
    const text = payload.delta.message.content.text;
    if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > 65_536) {
      return { ok: false, error: "PAYLOAD_INVALID" };
    }
    if (text.length === 0) return { ok: true, observations: [], terminal: false };
    const observation = this.observation({ kind: "delta", itemId: `cohere_text_${index}`, index, text });
    return observation ? { ok: true, observations: [observation], terminal: false }
      : { ok: false, error: "SEQUENCE_EXHAUSTED" };
  }

  private endContent(payload: Record<string, unknown>): CohereChatV2SseResultV1 {
    const index = nonnegativeSafeInteger(payload.index);
    const block = index === undefined ? undefined : this.blocks.get(index);
    if (index === undefined || !block || block.closed) return { ok: false, error: "CONTENT_BLOCK_INVALID" };
    block.closed = true;
    return { ok: true, observations: [], terminal: false };
  }

  private endMessage(payload: Record<string, unknown>): CohereChatV2SseResultV1 {
    if (this.blocks.size === 0 || [...this.blocks.values()].some((block) => !block.closed)
      || !isRecord(payload.delta)) return { ok: false, error: "STREAM_ORDER_INVALID" };
    const finish = payload.delta.finish_reason === "COMPLETE" ? "complete"
      : payload.delta.finish_reason === "MAX_TOKENS" ? "length" : undefined;
    if (!finish) return { ok: false, error: "PAYLOAD_INVALID" };
    const usage = parseUsage(payload.delta.usage, this.sequence + 1);
    if (!usage) return { ok: false, error: "USAGE_INVALID" };
    const usageObservation = this.observation({ kind: "usage", categories: usage, aggregation: "final" });
    if (!usageObservation) return { ok: false, error: "SEQUENCE_EXHAUSTED" };
    const terminalObservation = this.observation({ kind: "terminal", finish });
    if (!terminalObservation) return { ok: false, error: "SEQUENCE_EXHAUSTED" };
    this.terminal = true;
    return { ok: true, observations: [usageObservation, terminalObservation], terminal: true };
  }

  private observation(frame: unknown): ExecutionProviderObservation | null {
    if (this.sequence >= 2_147_483_647) return null;
    const parsed = ExecutionProviderObservationV1.safeParse({ schemaVersion: 1, attemptId: this.attemptId,
      sequence: this.sequence + 1, observedAtUtc: this.now(), frame });
    if (!parsed.success) return null;
    this.sequence += 1;
    return parsed.data;
  }
}

function parseUsage(value: unknown, sequence: number) {
  if (!isRecord(value) || !isRecord(value.tokens) || !isRecord(value.billed_units)) return null;
  const inputTokens = nonnegativeSafeInteger(value.tokens.input_tokens);
  const outputTokens = nonnegativeSafeInteger(value.tokens.output_tokens);
  const billedInputTokens = nonnegativeSafeInteger(value.billed_units.input_tokens);
  const billedOutputTokens = nonnegativeSafeInteger(value.billed_units.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined
    || billedInputTokens === undefined || billedOutputTokens === undefined) return null;
  return [
    { observationKey: "cohere_billed_input_tokens", providerCategory: "billed_units.input_tokens",
      canonicalCategory: "input_tokens", unit: "token" as const, scope: "request_input", amount: String(billedInputTokens), sequence },
    { observationKey: "cohere_billed_output_tokens", providerCategory: "billed_units.output_tokens",
      canonicalCategory: "output_tokens", unit: "token" as const, scope: "request_output", amount: String(billedOutputTokens), sequence },
    { observationKey: "cohere_input_tokens_for_fit", providerCategory: "tokens.input_tokens",
      canonicalCategory: "provider_input_tokens_for_fit", unit: "token" as const, scope: "request_input", amount: String(inputTokens), sequence },
  ];
}
