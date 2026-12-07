import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson } from "@noitra/admission";
import { buildProviderRequestPayloadV1, validateProviderRequestBodyV1 } from "../dist/request-payload.js";
import {
  estimateProviderInputTokensLocallyV1,
  resolveLocalProviderTokenizerProfileV1,
} from "../dist/local-token-estimator.js";

const text = new TextEncoder();
const input = {
  schemaVersion: 1,
  requestedModelId: "gpt-4o",
  reservedOutputTokens: 128,
  maxOutputTokens: 256,
  maxRequestPayloadBytes: 16_384,
  prompt: {
    schemaVersion: 1,
    systemText: "Be concise.",
    messages: [{ role: "user", content: "Count this text locally." }],
  },
};

function payload(
  apiSurface = "openai_chat_completions_sse_v1",
  overrides = {},
) {
  const result = buildProviderRequestPayloadV1({
    ...input,
    apiSurface,
    ...overrides,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(`REQUEST_PAYLOAD_${result.reason}`);
  return result.bytes;
}

test("estimates canonical text requests locally and binds the estimate to exact request bytes", () => {
  const requestPayloadBytes = payload();
  const result = estimateProviderInputTokensLocallyV1({
    apiSurface: "openai_chat_completions_sse_v1",
    requestedModelId: "gpt-4o",
    requestPayloadBytes,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(
    result.estimate.assurance,
    "local_estimate_requires_calibration",
  );
  assert.equal(result.estimate.tokenizerMode, "model_mapped_tiktoken");
  assert.equal(result.estimate.modalities.join(","), "text");
  assert.ok(Number.isSafeInteger(result.estimate.inputTokenEstimate));
  assert.ok(result.estimate.inputTokenEstimate > 0);
  assert.equal(result.estimate.requestPayloadDigest.length, 64);
});

test("estimates Groq's strict non-stream request as provider-controlled text requiring calibration", () => {
  const requestedModelId = "llama-3.3-70b-versatile";
  const bytes = payload("groq_chat_completions_json_v1", { requestedModelId });
  assert.equal(validateProviderRequestBodyV1(
    "groq_chat_completions_json_v1", JSON.parse(new TextDecoder().decode(bytes)), requestedModelId, 128,
  ), true);
  const profile = resolveLocalProviderTokenizerProfileV1({
    apiSurface: "groq_chat_completions_json_v1",
    requestedModelId,
  });
  assert.equal(profile.ok, true);
  if (!profile.ok) return;
  assert.equal(profile.tokenizerMode, "cross_provider_proxy_tiktoken");
  const estimate = estimateProviderInputTokensLocallyV1({
    apiSurface: "groq_chat_completions_json_v1",
    requestedModelId,
    requestPayloadBytes: bytes,
  });
  assert.equal(estimate.ok, true, `${JSON.stringify(estimate)}; ${new TextDecoder().decode(bytes)}`);
  if (estimate.ok) assert.equal(estimate.estimate.assurance, "local_estimate_requires_calibration");
  assert.deepEqual(estimateProviderInputTokensLocallyV1({
    apiSurface: "groq_chat_completions_json_v1",
    requestedModelId: "gpt-4o",
    requestPayloadBytes: bytes,
  }), { ok: false, reason: "REQUEST_BODY_INVALID" });
});

test("uses one bounded proxy tokenizer for provider-controlled model IDs", () => {
  const profile = resolveLocalProviderTokenizerProfileV1({
    apiSurface: "anthropic_messages_sse_v1",
    requestedModelId: "provider-controlled/model-1",
  });
  assert.equal(profile.ok, true);
  if (!profile.ok) return;
  assert.equal(profile.tokenizerMode, "cross_provider_proxy_tiktoken");
  assert.match(profile.tokenizerRevision, /cl100k_base/u);
});

test("fails closed for structured, tool, and multimodal payloads", () => {
  const base = JSON.parse(new TextDecoder().decode(payload()));
  const cases = [
    { ...base, tools: [] },
    { ...base, response_format: { type: "json_object" } },
    { ...base, messages: [{ role: "user", content: [{ type: "image_url" }] }] },
  ];
  for (const body of cases) {
    const result = estimateProviderInputTokensLocallyV1({
      apiSurface: "openai_chat_completions_sse_v1",
      requestedModelId: "gpt-4o",
      requestPayloadBytes: text.encode(canonicalJson(body)),
    });
    assert.deepEqual(result, { ok: false, reason: "MODALITY_UNSUPPORTED" });
  }
});

test("rejects non-canonical, malformed UTF-8, empty, and oversized request bytes", () => {
  const valid = payload();
  const nonCanonical = text.encode(
    `${JSON.stringify(JSON.parse(new TextDecoder().decode(valid)))} `,
  );
  const cases = [
    { bytes: nonCanonical, reason: "NON_CANONICAL_PAYLOAD" },
    { bytes: new Uint8Array([0xc3, 0x28]), reason: "REQUEST_BODY_INVALID" },
    { bytes: new Uint8Array(), reason: "INPUT_INVALID" },
    { bytes: new Uint8Array(5_242_881), reason: "INPUT_INVALID" },
  ];
  for (const item of cases) {
    const result = estimateProviderInputTokensLocallyV1({
      apiSurface: "openai_chat_completions_sse_v1",
      requestedModelId: "gpt-4o",
      requestPayloadBytes: item.bytes,
    });
    assert.deepEqual(result, { ok: false, reason: item.reason });
  }
});

test("rejects invalid profiles without attempting tokenization", () => {
  assert.deepEqual(
    resolveLocalProviderTokenizerProfileV1({
      apiSurface: "unknown_surface",
      requestedModelId: "gpt-4o",
    }),
    { ok: false, reason: "INPUT_INVALID" },
  );
  assert.deepEqual(estimateProviderInputTokensLocallyV1(null), {
    ok: false,
    reason: "INPUT_INVALID",
  });
});
