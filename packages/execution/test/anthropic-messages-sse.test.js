import assert from "node:assert/strict";
import test from "node:test";
import { AnthropicMessagesSseAdapterV1 } from "../dist/anthropic-messages-sse.js";

const attemptId = "a04a3e5d-5c2b-4fd1-ae7a-8f0d3b6e2c91";
const timestamp = "2026-11-22T00:00:00.000Z";

function record(event, payload) {
  return { event, data: JSON.stringify({ type: event, ...payload }) };
}

function start(adapter) {
  return adapter.consume(record("message_start", {
    message: {
      id: "msg_test_123",
      type: "message",
      role: "assistant",
      model: "claude-test-revision",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 11, output_tokens: 1 },
    },
  }));
}

test("Anthropic stream emits only text-block deltas, never thinking or signature data", () => {
  const adapter = new AnthropicMessagesSseAdapterV1(attemptId, () => timestamp);
  const opened = start(adapter);
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.observations.map((item) => item.frame.kind), ["opened", "usage"]);

  assert.equal(adapter.consume(record("content_block_start", {
    index: 0, content_block: { type: "text", text: "" },
  })).ok, true);
  const text = adapter.consume(record("content_block_delta", {
    index: 0, delta: { type: "text_delta", text: "Candidate text" },
  }));
  assert.equal(text.ok, true);
  assert.deepEqual(text.observations.map((item) => item.frame), [
    { kind: "delta", itemId: "anthropic_text_0", index: 0, text: "Candidate text" },
  ]);
  assert.equal(adapter.consume(record("content_block_stop", { index: 0 })).ok, true);

  assert.equal(adapter.consume(record("content_block_start", {
    index: 1, content_block: { type: "thinking", thinking: "private reasoning" },
  })).ok, true);
  assert.deepEqual(adapter.consume(record("content_block_delta", {
    index: 1, delta: { type: "thinking_delta", thinking: "more private reasoning" },
  })), { ok: true, observations: [], terminal: false });
  assert.deepEqual(adapter.consume(record("content_block_delta", {
    index: 1, delta: { type: "signature_delta", signature: "signature-bytes" },
  })), { ok: true, observations: [], terminal: false });
  assert.equal(adapter.consume(record("content_block_stop", { index: 1 })).ok, true);

  const delta = adapter.consume(record("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 7 },
  }));
  assert.equal(delta.ok, true);
  assert.deepEqual(delta.observations.map((item) => item.frame.kind), ["usage"]);
  const terminal = adapter.consume(record("message_stop", {}));
  assert.equal(terminal.ok, true);
  assert.deepEqual(terminal.observations.map((item) => item.frame.kind), ["terminal"]);
  assert.equal(terminal.observations[0].frame.finish, "complete");
});

test("Anthropic context-window terminal reason is recorded as an error, never a candidate", () => {
  const adapter = new AnthropicMessagesSseAdapterV1(attemptId, () => timestamp);
  assert.equal(start(adapter).ok, true);
  assert.equal(adapter.consume(record("message_delta", {
    delta: { stop_reason: "model_context_window_exceeded" },
  })).ok, true);
  const terminal = adapter.consume(record("message_stop", {}));
  assert.equal(terminal.ok, true);
  assert.equal(terminal.observations[0].frame.kind, "terminal");
  assert.equal(terminal.observations[0].frame.finish, "error");
});
