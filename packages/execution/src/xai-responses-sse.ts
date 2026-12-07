import { ExecutionProviderObservationV1, type ExecutionProviderObservation } from "@noitra/contracts/v1";
import type { SseRecordV1 } from "./sse.js";

export type XaiResponsesSseErrorV1 =
  | "ATTEMPT_ID_INVALID" | "EVENT_UNSUPPORTED" | "PAYLOAD_INVALID" | "STREAM_ORDER_INVALID"
  | "USAGE_INVALID" | "SEQUENCE_INVALID" | "RECORD_AFTER_TERMINAL" | "STREAM_ENDED_WITHOUT_COMPLETED";

export type XaiResponsesSseResultV1 =
  | { ok: true; observations: ExecutionProviderObservation[]; terminal: boolean }
  | { ok: false; error: XaiResponsesSseErrorV1 };

const Uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KnownEvents = new Set([
  "response.created", "response.in_progress", "response.output_item.added", "response.output_item.done",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done",
  "response.content_part.added", "response.content_part.done", "response.output_text.delta",
  "response.output_text.done", "response.completed", "response.failed", "response.incomplete",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

function nonnegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Normalizes xAI Responses SSE without network, route, or credential access.
 * Reasoning-summary payloads and non-text response details are deliberately discarded.
 * The HTTP caller must still enforce the pinned route, one-use permit, endpoint, limits,
 * cancellation, and durable settlement lifecycle.
 */
export class XaiResponsesSseAdapterV1 {
  private sequence = 0;
  private providerSequence = -1;
  private opened = false;
  private completed = false;
  private observedModel: string | undefined;
  private remoteRequestId: string | undefined;

  constructor(private readonly attemptId: string, private readonly now: () => string = () => new Date().toISOString()) {}

  consume(record: SseRecordV1): XaiResponsesSseResultV1 {
    const before = { sequence: this.sequence, providerSequence: this.providerSequence, opened: this.opened,
      completed: this.completed, observedModel: this.observedModel, remoteRequestId: this.remoteRequestId };
    const result = this.process(record);
    if (!result.ok) {
      this.sequence = before.sequence;
      this.providerSequence = before.providerSequence;
      this.opened = before.opened;
      this.completed = before.completed;
      this.observedModel = before.observedModel;
      this.remoteRequestId = before.remoteRequestId;
    }
    return result;
  }

  finishStream(): XaiResponsesSseResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    return this.completed
      ? { ok: true, observations: [], terminal: true }
      : { ok: false, error: "STREAM_ENDED_WITHOUT_COMPLETED" };
  }

  private process(record: SseRecordV1): XaiResponsesSseResultV1 {
    if (!Uuid.test(this.attemptId)) return { ok: false, error: "ATTEMPT_ID_INVALID" };
    if (this.completed) return { ok: false, error: "RECORD_AFTER_TERMINAL" };
    if (!KnownEvents.has(record.event) && record.event !== "error") return { ok: false, error: "EVENT_UNSUPPORTED" };
    let payload: unknown;
    try { payload = JSON.parse(record.data); }
    catch { return { ok: false, error: "PAYLOAD_INVALID" }; }
    if (!isRecord(payload) || !boundedString(payload.type, 128) || payload.type !== record.event) {
      return { ok: false, error: "PAYLOAD_INVALID" };
    }
    const event = payload.type;
    if (!KnownEvents.has(event) && event !== "error") return { ok: false, error: "EVENT_UNSUPPORTED" };
    const providerSequence = nonnegativeSafeInteger(payload.sequence_number);
    if (providerSequence === undefined || providerSequence <= this.providerSequence) return { ok: false, error: "SEQUENCE_INVALID" };
    this.providerSequence = providerSequence;

    if (event === "response.created") return this.created(payload);
    if (event === "response.in_progress") {
      return this.opened ? { ok: true, observations: [], terminal: false } : { ok: false, error: "STREAM_ORDER_INVALID" };
    }
    if (event === "response.failed" || event === "response.incomplete" || event === "error") {
      if (!this.opened) {
        const response = isRecord(payload.response) ? payload.response : undefined;
        const opened = this.open(response);
        if (!opened) return { ok: false, error: "PAYLOAD_INVALID" };
        const fault = this.observation({ kind: "fault", code: "PROVIDER_RESPONSE_INCOMPLETE", retryClass: "ambiguous" });
        if (!fault) return { ok: false, error: "PAYLOAD_INVALID" };
        this.completed = true;
        return { ok: true, observations: [opened, fault], terminal: true };
      }
      const fault = this.observation({ kind: "fault", code: "PROVIDER_RESPONSE_INCOMPLETE", retryClass: "ambiguous" });
      if (!fault) return { ok: false, error: "PAYLOAD_INVALID" };
      this.completed = true;
      return { ok: true, observations: [fault], terminal: true };
    }
    if (event === "response.reasoning_summary_part.added" || event === "response.reasoning_summary_part.done"
      || event === "response.reasoning_summary_text.delta" || event === "response.reasoning_summary_text.done") {
      return { ok: true, observations: [], terminal: false };
    }
    if (!this.opened) return { ok: false, error: "STREAM_ORDER_INVALID" };
    if (event === "response.output_item.added" || event === "response.output_item.done") {
      if (!isRecord(payload.item) || !boundedString(payload.item.type, 64)) return { ok: false, error: "PAYLOAD_INVALID" };
      return payload.item.type === "message" || payload.item.type === "reasoning"
        ? { ok: true, observations: [], terminal: false }
        : { ok: false, error: "EVENT_UNSUPPORTED" };
    }
    if (event === "response.content_part.added" || event === "response.content_part.done") {
      if (payload.part !== undefined && (!isRecord(payload.part) || payload.part.type !== "output_text")) {
        return { ok: false, error: "EVENT_UNSUPPORTED" };
      }
      return { ok: true, observations: [], terminal: false };
    }
    if (event === "response.output_text.done") {
      return typeof payload.text === "string" && new TextEncoder().encode(payload.text).byteLength <= 1_048_576
        ? { ok: true, observations: [], terminal: false } : { ok: false, error: "PAYLOAD_INVALID" };
    }
    if (event === "response.output_text.delta") {
      const outputIndex = nonnegativeSafeInteger(payload.output_index);
      if (typeof payload.delta !== "string" || new TextEncoder().encode(payload.delta).byteLength > 65_536
        || outputIndex === undefined || outputIndex > 1023
        || !boundedString(payload.item_id, 512)) return { ok: false, error: "PAYLOAD_INVALID" };
      if (payload.delta.length === 0) return { ok: true, observations: [], terminal: false };
      const observation = this.observation({ kind: "delta", itemId: "xai_output_text", index: outputIndex, text: payload.delta });
      return observation ? { ok: true, observations: [observation], terminal: false } : { ok: false, error: "PAYLOAD_INVALID" };
    }
    if (event === "response.completed") return this.complete(payload);
    return { ok: false, error: "EVENT_UNSUPPORTED" };
  }

  private created(payload: Record<string, unknown>): XaiResponsesSseResultV1 {
    if (this.opened || !isRecord(payload.response) || payload.response.status !== "in_progress") {
      return { ok: false, error: "STREAM_ORDER_INVALID" };
    }
    const opened = this.open(payload.response);
    return opened ? { ok: true, observations: [opened], terminal: false } : { ok: false, error: "PAYLOAD_INVALID" };
  }

  private open(response: Record<string, unknown> | undefined): ExecutionProviderObservation | null {
    if (this.opened) return null;
    const id = response?.id;
    const model = response?.model;
    if (id !== undefined && !boundedString(id, 512)) return null;
    if (model !== undefined && !boundedString(model, 512)) return null;
    this.remoteRequestId = typeof id === "string" ? id : undefined;
    this.observedModel = typeof model === "string" ? model : undefined;
    const observation = this.observation({ kind: "opened",
      ...(this.remoteRequestId === undefined ? {} : { remoteRequestId: this.remoteRequestId }),
      ...(this.observedModel === undefined ? {} : { observedModel: this.observedModel }),
    });
    if (!observation) return null;
    this.opened = true;
    return observation;
  }

  private complete(payload: Record<string, unknown>): XaiResponsesSseResultV1 {
    if (!isRecord(payload.response) || payload.response.status !== "completed") {
      return { ok: false, error: "PAYLOAD_INVALID" };
    }
    const response = payload.response;
    if (!isRecord(response.usage)) return { ok: false, error: "USAGE_INVALID" };
    if ((response.id !== undefined && response.id !== this.remoteRequestId)
      || (response.model !== undefined && response.model !== this.observedModel)) return { ok: false, error: "PAYLOAD_INVALID" };
    const usage = usageQuantities(response.usage, this.sequence + 1);
    if (!usage) return { ok: false, error: "USAGE_INVALID" };
    const usageObservation = this.observation({ kind: "usage", categories: usage, aggregation: "final" });
    const terminal = this.observation({ kind: "terminal", finish: "complete", observedModel: this.observedModel });
    if (!usageObservation || !terminal) return { ok: false, error: "PAYLOAD_INVALID" };
    this.completed = true;
    return { ok: true, observations: [usageObservation, terminal], terminal: true };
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

function usageQuantities(value: Record<string, unknown>, sequence: number) {
  const input = nonnegativeSafeInteger(value.input_tokens);
  const output = nonnegativeSafeInteger(value.output_tokens);
  const total = nonnegativeSafeInteger(value.total_tokens);
  const costTicks = nonnegativeSafeInteger(value.cost_in_usd_ticks);
  const inputDetails = value.input_tokens_details;
  const outputDetails = value.output_tokens_details;
  if (input === undefined || output === undefined || total !== input + output || costTicks === undefined
    || sequence > 2_147_483_647 || (inputDetails !== undefined && !isRecord(inputDetails))
    || (outputDetails !== undefined && !isRecord(outputDetails))) return null;
  const cached = isRecord(inputDetails) && Object.hasOwn(inputDetails, "cached_tokens")
    ? nonnegativeSafeInteger(inputDetails.cached_tokens) : 0;
  const reasoning = isRecord(outputDetails) && Object.hasOwn(outputDetails, "reasoning_tokens")
    ? nonnegativeSafeInteger(outputDetails.reasoning_tokens) : 0;
  if (cached === undefined || reasoning === undefined || cached > input || reasoning > output) return null;
  const quantities = [
    { observationKey: "xai_input_tokens", providerCategory: "input_tokens", canonicalCategory: "input_tokens", unit: "token", scope: "request_input", amount: String(input - cached), sequence },
    { observationKey: "xai_output_tokens", providerCategory: "output_tokens", canonicalCategory: "output_tokens", unit: "token", scope: "request_output", amount: String(output - reasoning), sequence },
    ...(isRecord(inputDetails) && Object.hasOwn(inputDetails, "cached_tokens") ? [{
      observationKey: "xai_cached_input_tokens", providerCategory: "input_tokens_details.cached_tokens",
      canonicalCategory: "cached_input_tokens", unit: "token", scope: "request_input", amount: String(cached), sequence,
    }] : []),
    ...(isRecord(outputDetails) && Object.hasOwn(outputDetails, "reasoning_tokens") ? [{
      observationKey: "xai_reasoning_tokens", providerCategory: "output_tokens_details.reasoning_tokens",
      canonicalCategory: "reasoning_tokens", unit: "token", scope: "request_output", amount: String(reasoning), sequence,
    }] : []),
    { observationKey: "xai_cost_usd_ticks", providerCategory: "cost_in_usd_ticks",
      canonicalCategory: "provider_cost_usd_ticks", unit: "usd_tick", scope: "request", amount: String(costTicks), sequence },
  ];
  return ExecutionProviderObservationV1.shape.frame.safeParse({ kind: "usage", categories: quantities,
    aggregation: "final" }).success ? quantities : null;
}
