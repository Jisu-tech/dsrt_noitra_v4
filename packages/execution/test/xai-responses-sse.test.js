import assert from "node:assert/strict";
import test from "node:test";
import { XaiResponsesSseAdapterV1 } from "../dist/xai-responses-sse.js";

const attemptId = "a1234567-1234-4234-8234-123456789abc";
const event = (type, sequence_number, body = {}) => ({
  event: type,
  data: JSON.stringify({ type, sequence_number, ...body }),
});

test("xAI Responses suppresses reasoning and retains terminal usage and exact cost ticks", () => {
  const adapter = new XaiResponsesSseAdapterV1(
    attemptId,
    () => "2026-12-02T00:00:00.000Z",
  );
  const opened = adapter.consume(
    event("response.created", 0, {
      response: { id: "resp-1", model: "grok-test", status: "in_progress" },
    }),
  );
  assert.equal(opened.observations[0].frame.kind, "opened");

  const reasoning = adapter.consume(
    event("response.reasoning_summary_text.delta", 1, { delta: "private" }),
  );
  assert.deepEqual(reasoning.observations, []);
  const delta = adapter.consume(
    event("response.output_text.delta", 2, {
      item_id: "item-1",
      output_index: 0,
      delta: "Answer",
    }),
  );
  assert.equal(delta.observations[0].frame.text, "Answer");

  const completed = adapter.consume(
    event("response.completed", 3, {
      response: {
        id: "resp-1",
        model: "grok-test",
        status: "completed",
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          total_tokens: 14,
          cost_in_usd_ticks: 123,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens_details: { reasoning_tokens: 1 },
        },
      },
    }),
  );
  assert.equal(completed.terminal, true);
  assert.deepEqual(completed.observations[1].frame, {
    kind: "terminal",
    finish: "complete",
    observedModel: "grok-test",
  });
  const categories = completed.observations[0].frame.categories;
  assert.equal(
    categories.find(
      (item) => item.canonicalCategory === "provider_cost_usd_ticks",
    ).amount,
    "123",
  );
  assert.equal(
    categories.find((item) => item.canonicalCategory === "cached_input_tokens")
      .amount,
    "2",
  );
  assert.equal(
    categories.find((item) => item.canonicalCategory === "reasoning_tokens")
      .amount,
    "1",
  );
  assert.equal(adapter.finishStream().terminal, true);
});

test("xAI requires increasing sequence numbers, exact usage totals, and response.completed", () => {
  const adapter = new XaiResponsesSseAdapterV1(attemptId);
  adapter.consume(
    event("response.created", 1, {
      response: { id: "resp-2", status: "in_progress" },
    }),
  );
  assert.deepEqual(adapter.consume(event("response.in_progress", 1)), {
    ok: false,
    error: "SEQUENCE_INVALID",
  });
  assert.deepEqual(
    adapter.consume(
      event("response.completed", 2, {
        response: {
          id: "resp-2",
          status: "completed",
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            total_tokens: 4,
            cost_in_usd_ticks: 0,
          },
        },
      }),
    ),
    { ok: false, error: "USAGE_INVALID" },
  );
  assert.deepEqual(adapter.finishStream(), {
    ok: false,
    error: "STREAM_ENDED_WITHOUT_COMPLETED",
  });
});
