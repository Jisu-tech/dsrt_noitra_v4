import assert from "node:assert/strict";
import { test } from "node:test";
import { ByokModelCatalogError, listByokAccountModelsV1 } from "../src/lib/providers/byok-account-models.js";

async function withFetch<T>(fetcher: typeof fetch, action: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await action(); }
  finally { globalThis.fetch = original; }
}

test("BYOK model discovery uses a fixed HTTPS endpoint and returns stable account models", async () => {
  const apiKey = "sensitive-test-key";
  let requestedUrl = "";
  let request: RequestInit | undefined;
  const result = await withFetch(async (input, init) => {
    requestedUrl = String(input);
    request = init;
    return Response.json({ data: [{ id: "z-model" }, { id: "a-model" }] });
  }, () => listByokAccountModelsV1("openai", apiKey));

  assert.equal(requestedUrl, "https://api.openai.com/v1/models");
  assert.equal(request?.method, "GET");
  assert.equal(request?.redirect, "error");
  assert.equal(request?.cache, "no-store");
  assert.equal(new Headers(request?.headers).get("authorization"), `Bearer ${apiKey}`);
  assert.deepEqual(result.models.map((model) => model.modelId), ["a-model", "z-model"]);
  assert.equal(result.truncated, false);
  assert.equal(JSON.stringify(result).includes(apiKey), false);
});

test("an authenticated provider may return an empty account catalog", async () => {
  const result = await withFetch(async () => Response.json({ data: [] }),
    () => listByokAccountModelsV1("openai", "sensitive-test-key"));

  assert.deepEqual(result, { models: [], truncated: false });
});

test("BYOK discovery discards rejected-key response bodies and returns a sanitized error", async () => {
  let bodyCancelled = false;
  const fetcher: typeof fetch = async () => new Response(new ReadableStream({
    cancel() { bodyCancelled = true; },
  }), { status: 401 });

  await withFetch(fetcher, async () => {
    await assert.rejects(listByokAccountModelsV1("openai", "sensitive-test-key"), (error: unknown) =>
      error instanceof ByokModelCatalogError
      && error.code === "PROVIDER_KEY_REJECTED"
      && error.message === "PROVIDER_KEY_REJECTED");
  });
  assert.equal(bodyCancelled, true);
});

test("BYOK discovery rejects redirects and hides transport details", async () => {
  let request: RequestInit | undefined;
  await withFetch(async (_input, init) => {
    request = init;
    throw new Error("transport leaked sensitive-test-key");
  }, async () => {
    await assert.rejects(listByokAccountModelsV1("openai", "sensitive-test-key"), (error: unknown) =>
      error instanceof ByokModelCatalogError
      && error.code === "PROVIDER_CATALOG_UNAVAILABLE"
      && !error.message.includes("sensitive-test-key"));
  });
  assert.equal(request?.redirect, "error");
  assert.equal(request?.cache, "no-store");
  assert.ok(request?.signal instanceof AbortSignal);
});

test("BYOK discovery rejects malformed and oversized provider catalogs", async () => {
  await withFetch(async () => new Response("not-json"), async () => {
    await assert.rejects(listByokAccountModelsV1("openai", "sensitive-test-key"), (error: unknown) =>
      error instanceof ByokModelCatalogError && error.code === "PROVIDER_CATALOG_INVALID");
  });

  await withFetch(async () => new Response(" ".repeat(1024 * 1024 + 1)), async () => {
    await assert.rejects(listByokAccountModelsV1("openai", "sensitive-test-key"), (error: unknown) =>
      error instanceof ByokModelCatalogError && error.code === "PROVIDER_CATALOG_INVALID");
  });
});

test("each supported BYOK provider uses its registered model-catalog surface", async () => {
  const cases: Array<{
    provider: string;
    baseUrl: string;
    apiKeyHeader: string;
    body: unknown;
    modelId: string;
  }> = [
    { provider: "openai", baseUrl: "https://api.openai.com/v1/models", apiKeyHeader: "authorization", body: { data: [{ id: "openai-model" }] }, modelId: "openai-model" },
    { provider: "together", baseUrl: "https://api.together.ai/v1/models", apiKeyHeader: "authorization", body: { data: [{ id: "together-model" }] }, modelId: "together-model" },
    { provider: "anthropic", baseUrl: "https://api.anthropic.com/v1/models", apiKeyHeader: "x-api-key", body: { data: [{ id: "claude-model", display_name: "Claude" }], has_more: false }, modelId: "claude-model" },
    { provider: "xai", baseUrl: "https://api.x.ai/v1/language-models", apiKeyHeader: "authorization", body: { models: [{ id: "grok-model" }] }, modelId: "grok-model" },
    { provider: "cohere", baseUrl: "https://api.cohere.com/v1/models", apiKeyHeader: "authorization", body: { models: [{ name: "command-model" }] }, modelId: "command-model" },
    { provider: "groq", baseUrl: "https://api.groq.com/openai/v1/models", apiKeyHeader: "authorization", body: { data: [{ id: "groq-model", active: true }] }, modelId: "groq-model" },
    { provider: "mistral", baseUrl: "https://api.mistral.ai/v1/models", apiKeyHeader: "authorization", body: { data: [{ id: "mistral-model", name: "Mistral" }] }, modelId: "mistral-model" },
    { provider: "deepseek", baseUrl: "https://api.deepseek.com/models", apiKeyHeader: "authorization", body: { data: [{ id: "deepseek-model" }] }, modelId: "deepseek-model" },
    { provider: "google", baseUrl: "https://generativelanguage.googleapis.com/v1beta/models", apiKeyHeader: "x-goog-api-key", body: { models: [{ name: "models/gemini-model", supportedGenerationMethods: ["generateContent"] }] }, modelId: "gemini-model" },
    { provider: "cerebras", baseUrl: "https://api.cerebras.ai/v1/models", apiKeyHeader: "authorization", body: { data: [{ id: "cerebras-model" }] }, modelId: "cerebras-model" },
    { provider: "fireworks", baseUrl: "https://api.fireworks.ai/v1/accounts/fireworks/models", apiKeyHeader: "authorization", body: { models: [{ name: "accounts/fireworks/models/fireworks-model", displayName: "Fireworks", state: "READY", public: true, supportsServerless: true, conversationConfig: {} }] }, modelId: "accounts/fireworks/models/fireworks-model" },
  ];

  for (const item of cases) {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
    const result = await withFetch(async (input, init) => {
      requests.push({ url: String(input), init });
      return Response.json(item.body);
    }, () => listByokAccountModelsV1(item.provider, "sensitive-test-key"));

    assert.equal(result.models[0]?.modelId, item.modelId, `${item.provider} model ID`);
    assert.equal(requests.length, 1, `${item.provider} request count`);
    assert.ok(requests[0]?.url.startsWith(item.baseUrl), `${item.provider} endpoint`);
    const request = requests[0]?.init;
    assert.equal(request?.method, "GET", `${item.provider} method`);
    assert.equal(request?.redirect, "error", `${item.provider} redirect policy`);
    assert.equal(request?.cache, "no-store", `${item.provider} cache policy`);
    assert.equal(new Headers(request?.headers).get(item.apiKeyHeader), item.apiKeyHeader === "authorization"
      ? "Bearer sensitive-test-key" : "sensitive-test-key", `${item.provider} authentication`);
  }

  const openRouterRequests: string[] = [];
  const openRouterResult = await withFetch(async (input) => {
    const url = String(input);
    openRouterRequests.push(url);
    return url.endsWith("/key")
      ? Response.json({ data: { label: "test key" } })
      : Response.json({ data: [{ id: "openrouter/model", name: "OpenRouter model" }] });
  }, () => listByokAccountModelsV1("openrouter", "sensitive-test-key"));
  assert.deepEqual(openRouterRequests, ["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/v1/models"]);
  assert.equal(openRouterResult.models[0]?.modelId, "openrouter/model");
});

test("paginated BYOK catalogs advance their provider cursor and stop at the terminal page", async () => {
  const requests: URL[] = [];
  const result = await withFetch(async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    if (requests.length === 1) {
      return Response.json({ data: [{ id: "claude-1", display_name: "Claude 1" }], has_more: true, last_id: "claude-1" });
    }
    return Response.json({ data: [{ id: "claude-2", display_name: "Claude 2" }], has_more: false });
  }, () => listByokAccountModelsV1("anthropic", "sensitive-test-key"));

  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.searchParams.get("limit"), "1000");
  assert.equal(requests[1]?.searchParams.get("after_id"), "claude-1");
  assert.deepEqual(result.models.map((model) => model.modelId), ["claude-1", "claude-2"]);
  assert.equal(result.truncated, false);
});
