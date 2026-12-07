import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson } from "@noitra/admission";
import { classifyProviderRequestPayloadV1 } from "../src/data-classification.js";
import { buildProviderRequestPayloadV1 } from "../src/request-payload.js";

test("classifies the exact Groq JSON request and rejects cross-surface request options", () => {
  const input = {
    schemaVersion: 1,
    apiSurface: "groq_chat_completions_json_v1",
    requestedModelId: "llama-test",
    reservedOutputTokens: 128,
    maxOutputTokens: 256,
    maxRequestPayloadBytes: 16_384,
    prompt: { schemaVersion: 1, systemText: "Be concise.", messages: [{ role: "user", content: "Question?" }] },
  };
  const payload = buildProviderRequestPayloadV1(input);
  assert.equal(payload.ok, true);
  if (!payload.ok) return;
  const classified = classifyProviderRequestPayloadV1({
    payload: payload.bytes, requestedModelId: input.requestedModelId, reservedOutputTokens: input.reservedOutputTokens,
  });
  assert.equal(classified.ok, true);
  if (!classified.ok) return;
  assert.equal(classified.apiSurface, "groq_chat_completions_json_v1");

  const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload.bytes)) as Record<string, unknown>;
  const invalid = new TextEncoder().encode(canonicalJson({ ...body, stream_options: { include_usage: true } }));
  assert.deepEqual(classifyProviderRequestPayloadV1({
    payload: invalid, requestedModelId: input.requestedModelId, reservedOutputTokens: input.reservedOutputTokens,
  }), { ok: false, reason: "PROVIDER_PAYLOAD_INVALID" });
});
