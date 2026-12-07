import assert from "node:assert/strict";
import test from "node:test";
import {
  providerInferenceAdapterLabelV1,
  providerInferenceAdapterStatusV1,
} from "../src/lib/providers/inference-adapter-status.js";

test("Groq's implemented JSON adapter is distinguished from route and release approval", () => {
  assert.equal(providerInferenceAdapterLabelV1("groq"), "Groq Chat Completions (JSON)");
  const status = providerInferenceAdapterStatusV1("groq");
  assert.match(status, /adapter is implemented/u);
  assert.match(status, /approved endpoint and route/u);
  assert.match(status, /release qualification/u);
  assert.doesNotMatch(status, /streamed usage/u);
});

test("implemented adapters remain explicit and unsupported providers stay fail closed", () => {
  assert.equal(providerInferenceAdapterLabelV1("cohere"), "Cohere Chat v2");
  assert.equal(providerInferenceAdapterLabelV1("deepseek"), null);
  assert.match(providerInferenceAdapterStatusV1("deepseek"), /Inference is not implemented/u);
});
