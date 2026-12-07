import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { buildVerifiedProviderEndpointConfigV1 } from "../src/registry-endpoint-config.js";

const providerId = "8dcb40b2-32a4-44e1-a5ba-931beabbe913";

function config(overrides: Record<string, unknown> = {}) {
  const body = {
    schemaVersion: 1,
    configKey: "groq-chat-completions-json-v1",
    providerId,
    surfaceId: "groq_chat_completions_json_v1",
    endpointOrigin: "https://api.groq.com",
    endpointPath: "/openai/v1/chat/completions",
    host: "api.groq.com",
    allowedPathPrefixes: ["/openai/v1"],
    routePolicyDigest: "a".repeat(64),
    approvalState: "approved",
    ...overrides,
  };
  return { ...body, configDigest: digestJson(body) };
}

test("Groq JSON endpoint is pinned to the official HTTPS origin and exact API path", () => {
  const registryConfig = config();
  const result = buildVerifiedProviderEndpointConfigV1({
    registryConfig,
    expectedProviderId: providerId,
    expectedConfigKey: registryConfig.configKey,
    expectedConfigDigest: registryConfig.configDigest,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.endpointConfig.apiSurface, "groq_chat_completions_json_v1");
  assert.equal(result.endpointConfig.endpointUrl, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(result.endpointConfig.allowedOrigin, "https://api.groq.com");
});

test("Groq JSON endpoint rejects alternate origins, paths, and provider identities", () => {
  for (const invalid of [
    config({ endpointOrigin: "https://attacker.example", endpointPath: "/openai/v1/chat/completions", host: "attacker.example", allowedPathPrefixes: ["/openai/v1"] }),
    config({ endpointPath: "/v1/chat/completions", allowedPathPrefixes: ["/v1"] }),
  ]) {
    const result = buildVerifiedProviderEndpointConfigV1({
      registryConfig: invalid,
      expectedProviderId: providerId,
      expectedConfigKey: invalid.configKey,
      expectedConfigDigest: invalid.configDigest,
    });
    assert.deepEqual(result, { ok: false, reason: "REGISTRY_CONFIG_INVALID" });
  }
});
