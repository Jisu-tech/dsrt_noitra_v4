import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiChatCompletionsSseAdapterV1 } from "../dist/openai-chat-completions-sse.js";

const attemptId = "a1234567-1234-4234-8234-123456789abc";
const record = (payload) => ({
  event: "message",
  data: JSON.stringify(payload),
});

for (const profile of ["openai", "openrouter"]) {
  test(`${profile} Chat Completions preserves text and terminal usage ordering`, () => {
    const adapter = new OpenAiChatCompletionsSseAdapterV1(
      attemptId,
      () => "2026-12-02T00:00:00.000Z",
      profile,
    );
    const text = adapter.consume(
      record({
        id: "chatcmpl-1",
        model: "model-1",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "Answer" },
            finish_reason: null,
          },
        ],
      }),
    );
    assert.equal(text.ok, true);
    assert.deepEqual(
      text.observations.map((item) => item.frame.kind),
      ["opened", "delta"],
    );

    const finished = adapter.consume(
      record({
        id: "chatcmpl-1",
        model: "model-1",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }),
    );
    assert.equal(finished.ok, true);
    assert.equal(finished.terminal, false);

    const usage = adapter.consume(
      record({
        id: "chatcmpl-1",
        model: "model-1",
        choices: [],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      }),
    );
    assert.equal(usage.ok, true);
    assert.equal(usage.observations[0].frame.kind, "usage");
    assert.deepEqual(
      adapter.consume({ event: "message", data: "[DONE]" }).observations[0]
        .frame,
      { kind: "terminal", finish: "complete", observedModel: "model-1" },
    );
    assert.equal(adapter.finishStream().terminal, true);
  });
}

test("requires the explicit terminal marker and rejects unsupported tools", () => {
  const missingDone = new OpenAiChatCompletionsSseAdapterV1(attemptId);
  missingDone.consume(
    record({
      id: "chatcmpl-2",
      model: "model-1",
      choices: [
        { index: 0, delta: { content: "Answer" }, finish_reason: "stop" },
      ],
    }),
  );
  assert.deepEqual(missingDone.finishStream(), {
    ok: false,
    error: "STREAM_ENDED_WITHOUT_DONE",
  });

  const tools = new OpenAiChatCompletionsSseAdapterV1(attemptId);
  assert.deepEqual(
    tools.consume(
      record({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ id: "call-1" }] },
            finish_reason: null,
          },
        ],
      }),
    ),
    { ok: false, error: "TOOL_CALL_UNSUPPORTED" },
  );
});
