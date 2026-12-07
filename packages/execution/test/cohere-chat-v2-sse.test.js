import assert from "node:assert/strict";
import test from "node:test";
import { CohereChatV2SseAdapterV1 } from "../dist/cohere-chat-v2-sse.js";

const attemptId = "a1234567-1234-4234-8234-123456789abc";
const event = (type, body) => ({
  event: type,
  data: JSON.stringify({ type, ...body }),
});

test("Cohere Chat v2 captures text and keeps billed units separate from fit tokens", () => {
  const adapter = new CohereChatV2SseAdapterV1(
    attemptId,
    () => "2026-12-02T00:00:00.000Z",
  );
  assert.equal(
    adapter.consume(
      event("message-start", {
        id: "msg-1",
        delta: { message: { role: "assistant" } },
      }),
    ).ok,
    true,
  );
  assert.equal(
    adapter.consume(
      event("content-start", {
        index: 0,
        delta: { message: { content: { type: "text", text: "" } } },
      }),
    ).ok,
    true,
  );
  const delta = adapter.consume(
    event("content-delta", {
      index: 0,
      delta: { message: { content: { text: "Answer" } } },
    }),
  );
  assert.equal(delta.observations[0].frame.text, "Answer");
  assert.equal(adapter.consume(event("content-end", { index: 0 })).ok, true);
  const terminal = adapter.consume(
    event("message-end", {
      delta: {
        finish_reason: "COMPLETE",
        usage: {
          tokens: { input_tokens: 10, output_tokens: 3 },
          billed_units: { input_tokens: 8, output_tokens: 3 },
        },
      },
    }),
  );
  assert.equal(terminal.terminal, true);
  const categories = terminal.observations[0].frame.categories;
  assert.deepEqual(
    categories.map(({ canonicalCategory, amount }) => [
      canonicalCategory,
      amount,
    ]),
    [
      ["input_tokens", "8"],
      ["output_tokens", "3"],
      ["provider_input_tokens_for_fit", "10"],
    ],
  );
  assert.equal(adapter.finishStream().terminal, true);
  assert.deepEqual(adapter.consume(event("message-end", {})), {
    ok: false,
    error: "RECORD_AFTER_TERMINAL",
  });
});

test("Cohere rejects an unclosed content block and missing terminal usage", () => {
  const adapter = new CohereChatV2SseAdapterV1(attemptId);
  adapter.consume(
    event("message-start", {
      id: "msg-2",
      delta: { message: { role: "assistant" } },
    }),
  );
  adapter.consume(
    event("content-start", {
      index: 0,
      delta: { message: { content: { type: "text", text: "" } } },
    }),
  );
  assert.deepEqual(
    adapter.consume(
      event("message-end", { delta: { finish_reason: "COMPLETE", usage: {} } }),
    ),
    { ok: false, error: "STREAM_ORDER_INVALID" },
  );
  assert.deepEqual(adapter.finishStream(), {
    ok: false,
    error: "STREAM_ENDED_WITHOUT_MESSAGE_END",
  });
});
