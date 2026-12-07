import assert from "node:assert/strict";
import test from "node:test";
import { MistralChatCompletionsSseAdapterV1 } from "../dist/mistral-chat-completions-sse.js";

const attemptId = "a1234567-1234-4234-8234-123456789abc";
const model = "mistral-large-latest";
const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
const record = (payload) => ({ event: "message", data: JSON.stringify(payload) });

test("requires model identity, explicit final usage, and the provider terminal marker", () => {
  const adapter = new MistralChatCompletionsSseAdapterV1(attemptId);
  const opened = adapter.consume(record({ id: "cmpl-1", model, choices: [{ index: 0,
    delta: { role: "assistant", content: "A bounded answer." }, finish_reason: null }] }));
  assert.equal(opened.ok, true);
  assert.equal(opened.observations[0].frame.kind, "opened");
  assert.equal(opened.observations[1].frame.kind, "delta");

  const finished = adapter.consume(record({ id: "cmpl-1", model, choices: [{ index: 0,
    delta: {}, finish_reason: "stop" }] }));
  assert.equal(finished.ok, true);
  assert.equal(finished.terminal, false);

  const metered = adapter.consume(record({ id: "cmpl-1", model, choices: [], usage }));
  assert.equal(metered.ok, true);
  assert.equal(metered.observations[0].frame.kind, "usage");

  const terminal = adapter.consume({ event: "message", data: "[DONE]" });
  assert.equal(terminal.ok, true);
  assert.equal(terminal.observations[0].frame.finish, "complete");
  assert.equal(terminal.observations[0].frame.observedModel, model);
  assert.equal(adapter.finishStream().ok, true);
});

test("maps Mistral model_length to a truncated result and recognizes terminal provider errors", () => {
  const truncated = new MistralChatCompletionsSseAdapterV1(attemptId);
  assert.equal(truncated.consume(record({ id: "cmpl-2", model, choices: [{ index: 0,
    delta: { content: "partial" }, finish_reason: "model_length" }] })).ok, true);
  assert.equal(truncated.consume(record({ id: "cmpl-2", model, choices: [], usage })).ok, true);
  const terminal = truncated.consume({ event: "message", data: "[DONE]" });
  assert.equal(terminal.ok, true);
  assert.equal(terminal.observations[0].frame.finish, "length");

  const errored = new MistralChatCompletionsSseAdapterV1(attemptId);
  assert.equal(errored.consume(record({ id: "cmpl-3", model, choices: [{ index: 0,
    delta: {}, finish_reason: "error" }] })).ok, true);
  assert.equal(errored.consume(record({ id: "cmpl-3", model, choices: [], usage })).ok, true);
  assert.equal(errored.consume({ event: "message", data: "[DONE]" }).observations[0].frame.finish, "error");
});

test("rejects omitted identity or usage, reasoning payloads, invalid totals, and post-usage content", () => {
  const missingModel = new MistralChatCompletionsSseAdapterV1(attemptId);
  assert.deepEqual(missingModel.consume(record({ id: "cmpl-4", choices: [{ index: 0,
    delta: { content: "hidden" }, finish_reason: null }] })), { ok: false, error: "PAYLOAD_INVALID" });

  const reasoning = new MistralChatCompletionsSseAdapterV1(attemptId);
  assert.deepEqual(reasoning.consume(record({ id: "cmpl-5", model, choices: [{ index: 0,
    delta: { reasoning: "private reasoning" }, finish_reason: null }] })), { ok: false, error: "PAYLOAD_INVALID" });

  const badUsage = new MistralChatCompletionsSseAdapterV1(attemptId);
  badUsage.consume(record({ id: "cmpl-6", model, choices: [{ index: 0, delta: { content: "x" }, finish_reason: "stop" }] }));
  assert.deepEqual(badUsage.consume(record({ id: "cmpl-6", model, choices: [], usage: { ...usage, total_tokens: 19 } })),
    { ok: false, error: "USAGE_INVALID" });

  const missingUsage = new MistralChatCompletionsSseAdapterV1(attemptId);
  missingUsage.consume(record({ id: "cmpl-7", model, choices: [{ index: 0, delta: { content: "x" }, finish_reason: "stop" }] }));
  assert.deepEqual(missingUsage.consume({ event: "message", data: "[DONE]" }), { ok: false, error: "PAYLOAD_INVALID" });

  const lateContent = new MistralChatCompletionsSseAdapterV1(attemptId);
  lateContent.consume(record({ id: "cmpl-8", model, choices: [{ index: 0, delta: { content: "x" }, finish_reason: "stop" }] }));
  lateContent.consume(record({ id: "cmpl-8", model, choices: [], usage }));
  assert.deepEqual(lateContent.consume(record({ id: "cmpl-8", model, choices: [{ index: 0,
    delta: { content: "late" }, finish_reason: null }] })), { ok: false, error: "USAGE_INVALID" });
});
