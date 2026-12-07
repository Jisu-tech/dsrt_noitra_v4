import assert from "node:assert/strict";
import test from "node:test";
import { parseGroqChatCompletionsJsonV1 } from "../src/groq-chat-completions-json.js";

const attemptId = "a1234567-1234-4234-8234-123456789abc";
const response = (overrides: Record<string, unknown> = {}) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  model: "openai/gpt-oss-20b",
  choices: [{ index: 0, message: { role: "assistant", content: "A bounded answer." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25, queue_time: 0.02 },
  x_groq: { id: "req_01test" },
  ...overrides,
});

test("normalizes one complete Groq response with model identity and final usage", () => {
  const result = parseGroqChatCompletionsJsonV1({
    attemptId,
    requestedModelId: "llama-3.3-70b-versatile",
    value: response(),
    now: () => "2026-12-05T00:00:00.000Z",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.observations.map((item) => item.sequence), [1, 2, 3, 4]);
  assert.equal(result.observations[0]?.frame.kind, "opened");
  assert.equal(result.observations[0]?.frame.kind === "opened" && result.observations[0].frame.remoteRequestId, "req_01test");
  assert.equal(result.observations[0]?.frame.kind === "opened" && result.observations[0].frame.observedModel, "openai/gpt-oss-20b");
  assert.equal(result.observations[1]?.frame.kind === "delta" && result.observations[1].frame.text, "A bounded answer.");
  assert.equal(result.observations[2]?.frame.kind, "usage");
  assert.equal(result.observations[3]?.frame.kind === "terminal" && result.observations[3].frame.finish, "complete");
});

test("splits long UTF-8 output on code-point boundaries within observation limits", () => {
  const result = parseGroqChatCompletionsJsonV1({
    attemptId, requestedModelId: "llama-test",
    value: response({ choices: [{ index: 0, message: { role: "assistant", content: "🙂".repeat(20_000) }, finish_reason: "stop" }] }),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const deltas = result.observations.filter((item) => item.frame.kind === "delta");
  assert.ok(deltas.length > 1);
  assert.ok(deltas.every((item) => item.frame.kind === "delta" && new TextEncoder().encode(item.frame.text).byteLength <= 65_536));
  assert.equal(deltas.map((item) => item.frame.kind === "delta" ? item.frame.text : "").join(""), "🙂".repeat(20_000));
  const usage = result.observations.find((item) => item.frame.kind === "usage");
  assert.ok(usage && usage.frame.kind === "usage");
  if (usage?.frame.kind === "usage") assert.ok(usage.frame.categories.every((item) => item.sequence === usage.sequence));
});

test("requires exact, consistent provider usage and rejects absent or malformed terminal evidence", () => {
  for (const badUsage of [undefined, {}, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 99 }]) {
    const result = parseGroqChatCompletionsJsonV1({ attemptId, requestedModelId: "llama-test", value: response({ usage: badUsage }) });
    assert.deepEqual(result, { ok: false, error: "USAGE_INVALID" });
  }
  for (const badChoice of [
    { index: 0, message: { role: "assistant", content: "x", tool_calls: [] }, finish_reason: "stop" },
    { index: 0, message: { role: "assistant", content: "x", reasoning: "private" }, finish_reason: "stop" },
    { index: 0, message: { role: "assistant", content: "x" }, finish_reason: "tool_calls" },
  ]) {
    const result = parseGroqChatCompletionsJsonV1({ attemptId, requestedModelId: "llama-test", value: response({ choices: [badChoice] }) });
    assert.deepEqual(result, { ok: false, error: "RESPONSE_INVALID" });
  }
});

test("bounds output bytes and rejects invalid attempt and model identities", () => {
  assert.deepEqual(parseGroqChatCompletionsJsonV1({ attemptId: "bad", requestedModelId: "llama-test", value: response() }),
    { ok: false, error: "ATTEMPT_ID_INVALID" });
  assert.deepEqual(parseGroqChatCompletionsJsonV1({ attemptId, requestedModelId: "", value: response() }),
    { ok: false, error: "RESPONSE_INVALID" });
  assert.deepEqual(parseGroqChatCompletionsJsonV1({ attemptId, requestedModelId: "llama-test", value: response({
    choices: [{ index: 0, message: { role: "assistant", content: "x".repeat(2_097_153) }, finish_reason: "stop" }],
  }) }), { ok: false, error: "OUTPUT_TOO_LARGE" });
  assert.deepEqual(parseGroqChatCompletionsJsonV1({ attemptId, requestedModelId: "llama-test", value: response({
    choices: [{ index: 0, message: { role: "assistant", content: "\ud800" }, finish_reason: "stop" }],
  }) }), { ok: false, error: "RESPONSE_INVALID" });
});
