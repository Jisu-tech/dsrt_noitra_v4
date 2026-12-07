import { ExecutionProviderObservationV1, type ExecutionProviderObservation } from "@noitra/contracts/v1";
import type { SseRecordV1 } from "./sse.js";

export type AnthropicMessagesSseErrorV1 =
  | "ATTEMPT_ID_INVALID" | "EVENT_UNSUPPORTED" | "PAYLOAD_INVALID" | "STREAM_ORDER_INVALID"
  | "CONTENT_BLOCK_INVALID" | "USAGE_INVALID" | "RECORD_AFTER_TERMINAL" | "SEQUENCE_EXHAUSTED"
  | "STREAM_ENDED_WITHOUT_MESSAGE_STOP";

export type AnthropicMessagesSseResultV1 =
  | { ok: true; observations: ExecutionProviderObservation[]; terminal: boolean }
  | { ok: false; error: AnthropicMessagesSseErrorV1 };

type BlockKind = "text" | "tool_use" | "thinking" | "opaque";
type Finish = "complete" | "length" | "refusal" | "tool_request" | "error";

const Uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
 * Normalizes Anthropic Messages SSE records without network, route or credential access.
 * Thinking/signature data, tool arguments, and opaque provider blocks are never emitted
 * as candidate text. The caller still owns authorization, persistence and dispatch.
 */
export class AnthropicMessagesSseAdapterV1 {
  private sequence = 0;
  private opened = false;
  private terminal = false;
  private messageDeltaSeen = false;
  private remoteRequestId: string | undefined;
  private observedModel: string | undefined;
  private finish: Finish | undefined;
  private readonly blocks = new Map<number, BlockKind>();
  private readonly seenBlockIndexes = new Set<number>();

  constructor(private readonly attemptId: string, private readonly now: () => string = () => new Date().toISOString()) {}

  consume(record: SseRecordV1): AnthropicMessagesSseResultV1 {
    const before = {
      sequence: this.sequence, opened: this.opened, terminal: this.terminal,
      messageDeltaSeen: this.messageDeltaSeen, remoteRequestId: this.remoteRequestId,
      observedModel: this.observedModel, finish: this.finish,
      blocks: new Map(this.blocks), seenBlockIndexes: new Set(this.seenBlockIndexes),
    };
    const result = this.process(record);
    if (!result.ok) {
      this.sequence = before.sequence;
      this.opened = before.opened;
      this.terminal = before.terminal;
      this.messageDeltaSeen = before.messageDeltaSeen;
      this.remoteRequestId = before.remoteRequestId;
      this.observedModel = before.observedModel;
      this.finish = before.finish;
      this.blocks.clear();
      for (const [index, kind] of before.blocks) this.blocks.set(index, kind);
      this.seenBlockIndexes.clear();
      for (const index of before.seenBlockIndexes) this.seenBlockIndexes.add(index);
    }
    return result;
  }

  finishStream(): AnthropicMessagesSseResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    return this.terminal
      ? { ok: true, observations: [], terminal: true }
      : { ok: false, error: "STREAM_ENDED_WITHOUT_MESSAGE_STOP" };
  }

  private process(record: SseRecordV1): AnthropicMessagesSseResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    if (this.terminal) return { ok: false, error: "RECORD_AFTER_TERMINAL" };
    if (typeof record.event !== "string" || record.event.length > 80) return { ok: false, error: "EVENT_UNSUPPORTED" };
    // Anthropic explicitly allows new event types. They carry no authority in N4:
    // discard their payload and continue waiting for the known usage and terminal
    // events. In particular, an unknown event can never complete the attempt.
    if (!isKnownAnthropicEvent(record.event)) return { ok: true, observations: [], terminal: false };
    let payload: unknown;
    try { payload = JSON.parse(record.data); }
    catch { return { ok: false, error: "PAYLOAD_INVALID" }; }
    if (!isRecord(payload) || payload.type !== record.event) return { ok: false, error: "PAYLOAD_INVALID" };

    if (record.event === "error") {
      if (!isRecord(payload.error) || !boundedString(payload.error.type, 128)) return { ok: false, error: "PAYLOAD_INVALID" };
      const fault = this.observation({ kind: "fault", code: "PROVIDER_STREAM_ERROR", retryClass: "ambiguous" });
      if (!fault) return { ok: false, error: "PAYLOAD_INVALID" };
      this.terminal = true;
      return { ok: true, observations: [fault], terminal: true };
    }

    if (record.event === "ping") return { ok: true, observations: [], terminal: false };
    if (record.event === "message_start") return this.startMessage(payload);
    if (!this.opened) return { ok: false, error: "STREAM_ORDER_INVALID" };
    if (this.messageDeltaSeen && record.event !== "message_delta" && record.event !== "message_stop") {
      return { ok: false, error: "STREAM_ORDER_INVALID" };
    }
    switch (record.event) {
      case "content_block_start": return this.startBlock(payload);
      case "content_block_delta": return this.delta(payload);
      case "content_block_stop": return this.stopBlock(payload);
      case "message_delta": return this.messageDelta(payload);
      case "message_stop": return this.stopMessage();
      default: return { ok: false, error: "EVENT_UNSUPPORTED" };
    }
  }

  private startMessage(payload: Record<string, unknown>): AnthropicMessagesSseResultV1 {
    if (this.opened || this.messageDeltaSeen || this.terminal || !isRecord(payload.message)) return { ok: false, error: "STREAM_ORDER_INVALID" };
    const message = payload.message;
    if (message.type !== "message" || message.role !== "assistant" || message.stop_reason !== null
      || !Array.isArray(message.content) || message.content.length !== 0
      || !boundedString(message.id, 512) || !boundedString(message.model, 512)
      || !isRecord(message.usage)) return { ok: false, error: "PAYLOAD_INVALID" };
    const quantities = usageQuantities(message.usage, this.sequence + 2);
    if (!quantities) return { ok: false, error: "USAGE_INVALID" };
    this.remoteRequestId = message.id;
    this.observedModel = message.model;
    const opened = this.observation({ kind: "opened", remoteRequestId: message.id, observedModel: message.model });
    if (!opened) return { ok: false, error: "PAYLOAD_INVALID" };
    this.opened = true;
    const usage = this.observation({ kind: "usage", categories: quantities, aggregation: "snapshot" });
    if (!usage) return { ok: false, error: "PAYLOAD_INVALID" };
    return { ok: true, observations: [opened, usage], terminal: false };
  }

  private startBlock(payload: Record<string, unknown>): AnthropicMessagesSseResultV1 {
    const index = nonnegativeSafeInteger(payload.index);
    if (this.messageDeltaSeen || index === undefined || index > 1023 || this.seenBlockIndexes.has(index)
      || !isRecord(payload.content_block) || !boundedString(payload.content_block.type, 128)) {
      return { ok: false, error: "CONTENT_BLOCK_INVALID" };
    }
    const type = payload.content_block.type;
    const kind: BlockKind = type === "text" ? "text"
      : type === "tool_use" ? "tool_use"
        : type === "thinking" || type === "redacted_thinking" ? "thinking" : "opaque";
    if (type === "text" && payload.content_block.text !== "") return { ok: false, error: "CONTENT_BLOCK_INVALID" };
    this.blocks.set(index, kind);
    this.seenBlockIndexes.add(index);
    return { ok: true, observations: [], terminal: false };
  }

  private delta(payload: Record<string, unknown>): AnthropicMessagesSseResultV1 {
    const index = nonnegativeSafeInteger(payload.index);
    if (index === undefined || !this.blocks.has(index) || !isRecord(payload.delta)
      || !boundedString(payload.delta.type, 128)) return { ok: false, error: "CONTENT_BLOCK_INVALID" };
    const kind = this.blocks.get(index)!;
    const delta = payload.delta;
    if (kind === "text" && delta.type === "text_delta") {
      if (typeof delta.text !== "string" || new TextEncoder().encode(delta.text).byteLength > 65_536) return { ok: false, error: "PAYLOAD_INVALID" };
      if (delta.text.length === 0) return { ok: true, observations: [], terminal: false };
      const observation = this.observation({ kind: "delta", itemId: `anthropic_text_${index}`, index, text: delta.text });
      return observation ? { ok: true, observations: [observation], terminal: false } : { ok: false, error: "PAYLOAD_INVALID" };
    }
    if (kind === "thinking" && (delta.type === "thinking_delta" || delta.type === "signature_delta")) {
      return { ok: true, observations: [], terminal: false };
    }
    if (kind === "tool_use" && delta.type === "input_json_delta" && typeof delta.partial_json === "string"
      && new TextEncoder().encode(delta.partial_json).byteLength <= 65_536) {
      return { ok: true, observations: [], terminal: false };
    }
    return { ok: false, error: "CONTENT_BLOCK_INVALID" };
  }

  private stopBlock(payload: Record<string, unknown>): AnthropicMessagesSseResultV1 {
    const index = nonnegativeSafeInteger(payload.index);
    if (index === undefined || !this.blocks.has(index) || this.messageDeltaSeen) return { ok: false, error: "CONTENT_BLOCK_INVALID" };
    this.blocks.delete(index);
    return { ok: true, observations: [], terminal: false };
  }

  private messageDelta(payload: Record<string, unknown>): AnthropicMessagesSseResultV1 {
    if (this.blocks.size > 0 || !isRecord(payload.delta)) return { ok: false, error: "STREAM_ORDER_INVALID" };
    const stopReason = payload.delta.stop_reason;
    const contextLimit = stopReason === "model_context_window_exceeded";
    if (stopReason !== undefined && stopReason !== null) {
      if (contextLimit) {
        if (this.finish !== undefined) return { ok: false, error: "PAYLOAD_INVALID" };
        this.finish = "error";
      } else {
        const finish = mapFinish(stopReason);
        if (!finish || this.finish !== undefined && this.finish !== finish) return { ok: false, error: "PAYLOAD_INVALID" };
        this.finish = finish;
      }
    }
    const observations: ExecutionProviderObservation[] = [];
    if (payload.usage !== undefined) {
      if (!isRecord(payload.usage)) return { ok: false, error: "USAGE_INVALID" };
      const quantities = usageQuantities(payload.usage, this.sequence + 1);
      if (!quantities) return { ok: false, error: "USAGE_INVALID" };
      if (quantities.length > 0) {
        const usage = this.observation({ kind: "usage", categories: quantities, aggregation: "snapshot" });
        if (!usage) return { ok: false, error: "PAYLOAD_INVALID" };
        observations.push(usage);
      }
    }
    if (contextLimit) {
      const fault = this.observation({ kind: "fault", code: "PROVIDER_CONTEXT_LIMIT", retryClass: "never" });
      if (!fault) return { ok: false, error: "PAYLOAD_INVALID" };
      observations.push(fault);
      this.messageDeltaSeen = true;
      return { ok: true, observations, terminal: false };
    }
    this.messageDeltaSeen = true;
    return { ok: true, observations, terminal: false };
  }

  private stopMessage(): AnthropicMessagesSseResultV1 {
    if (!this.messageDeltaSeen || this.blocks.size > 0 || this.finish === undefined) return { ok: false, error: "STREAM_ORDER_INVALID" };
    const observation = this.observation({ kind: "terminal", finish: this.finish, observedModel: this.observedModel });
    if (!observation) return { ok: false, error: "PAYLOAD_INVALID" };
    this.terminal = true;
    return { ok: true, observations: [observation], terminal: true };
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

function isKnownAnthropicEvent(event: string): boolean {
  return event === "error" || event === "ping" || event === "message_start"
    || event === "content_block_start" || event === "content_block_delta"
    || event === "content_block_stop" || event === "message_delta" || event === "message_stop";
}

function mapFinish(value: unknown): Finish | undefined {
  switch (value) {
    case "end_turn":
    case "stop_sequence": return "complete";
    case "max_tokens": return "length";
    case "refusal": return "refusal";
    case "tool_use":
    case "pause_turn": return "tool_request";
    default: return undefined;
  }
}

function usageQuantities(value: Record<string, unknown>, sequence: number) {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 2_147_483_647) return null;
  const supportedFields = new Set([
    "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "server_tool_use",
  ]);
  if (Object.keys(value).some((field) => !supportedFields.has(field))) return null;
  const quantities: Array<{ observationKey: string; providerCategory: string; canonicalCategory: string; unit: "token" | "request"; scope: string; amount: string; sequence: number }> = [];
  const addToken = (providerField: string, canonicalCategory: string, scope: string, observationKey = providerField) => {
    if (!Object.hasOwn(value, providerField)) return true;
    const amount = nonnegativeSafeInteger(value[providerField]);
    if (amount === undefined) return false;
    quantities.push({ observationKey, providerCategory: providerField, canonicalCategory, unit: "token", scope, amount: String(amount), sequence });
    return true;
  };
  if (!addToken("input_tokens", "input_tokens", "request_input")
    || !addToken("output_tokens", "output_tokens", "request_output")
    || !addToken("cache_creation_input_tokens", "cache_creation_input_tokens", "request_input")
    || !addToken("cache_read_input_tokens", "cached_input_tokens", "request_input")) return null;

  if (Object.hasOwn(value, "server_tool_use")) {
    const usage = value.server_tool_use;
    if (!isRecord(usage)) return null;
    for (const field of Object.keys(usage)) {
      if (field !== "web_search_requests" && field !== "web_fetch_requests") return null;
      const amount = nonnegativeSafeInteger(usage[field]);
      if (amount === undefined) return null;
      quantities.push({ observationKey: field, providerCategory: `server_tool_use.${field}`,
        canonicalCategory: field, unit: "request", scope: "provider_server_tool", amount: String(amount), sequence });
    }
  }
  return quantities;
}
