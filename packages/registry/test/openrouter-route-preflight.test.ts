import assert from "node:assert/strict";
import test from "node:test";
import { preflightOwnerSelectedOpenRouterRouteV1 } from "../src/openrouter-route-preflight.js";

const nowUtc = "2026-12-07T12:00:00.000Z";
const modelId = "openai/gpt-oss-20b";
function routeFacts(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    providerKey: "openrouter",
    sourceManifestId: "4f9b8927-8aa2-4db2-8f8a-5e8ae456c165",
    sourceKey: "openrouter.public-route-facts",
    sourceScopeDigest: "a".repeat(64),
    parserRevision: "openrouter.route-facts.v1",
    modelId,
    displayName: "OpenAI: gpt-oss-20b",
    facts: {
      providerContextLengthTokens: 131072,
      topProviderContextLengthTokens: 65536,
      topProviderMaxCompletionTokens: 8192,
      inputModalities: ["text"],
      outputModalities: ["text"],
      rawPricingValues: { prompt: "0.00000015", completion: "0.00000050", input_cache_read: "0.000000075" },
      supportedParameters: ["temperature", "top_p"],
      endpointPaths: ["/api/v1/chat/completions"],
      tokenizer: null,
      topProviderModerated: true,
    },
    evidence: [{ observationId: "2d350838-08bc-4f20-9c54-c4e3b7355b3b", responseDigest: "b".repeat(64),
      verifiedUri: "https://openrouter.ai/api/v1/models", fetchedAtUtc: "2026-12-07T11:55:00.000Z" }],
    disposition: "candidate_only_no_route_authority",
    ...overrides,
  };
}
const accountModel = { modelId, lifecycle: "active" };

test("selected active text model with fresh chat and price facts is only preflight-ready", () => {
  const result = preflightOwnerSelectedOpenRouterRouteV1({ selectedModelId: modelId, accountModel,
    routeFacts: routeFacts(), nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.equal(result.status, "candidate_facts_ready");
  if (result.status !== "candidate_facts_ready") return;
  assert.equal(result.modelId, modelId);
  assert.equal(result.endpointPath, "/api/v1/chat/completions");
  assert.equal(result.contextLimitTokens, 65536);
  assert.equal(result.outputLimitTokens, 8192);
  assert.equal(result.tokenPricesUsdPerToken.cachedInput, "0.000000075");
  assert.equal(result.routeAuthorityGranted, false);
});

test("blocks changed model identity, stale evidence, unsupported modalities and missing cost facts", () => {
  const result = preflightOwnerSelectedOpenRouterRouteV1({ selectedModelId: modelId, accountModel,
    routeFacts: { ...routeFacts(), modelId: "another/model", facts: { ...routeFacts().facts,
      inputModalities: ["text", "image"], rawPricingValues: { prompt: "0.01", image: "0.1" }, endpointPaths: [] },
      evidence: [{ ...routeFacts().evidence[0], fetchedAtUtc: "2026-12-07T11:00:00.000Z" }] },
    nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.deepEqual(result, { status: "blocked", reasons: ["CHAT_COMPLETIONS_SURFACE_UNCONFIRMED", "ROUTE_FACT_MODEL_MISMATCH",
    "ROUTE_FACT_STALE", "TEXT_ONLY_CAPABILITY_UNCONFIRMED", "TOKEN_PRICE_FIELDS_UNSUPPORTED", "TOKEN_PRICE_MISSING"] });
});

test("account listing alone cannot pass preflight or authorize a route", () => {
  const result = preflightOwnerSelectedOpenRouterRouteV1({ selectedModelId: modelId,
    accountModel: { modelId, lifecycle: "unknown" }, routeFacts: routeFacts(), nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.deepEqual(result, { status: "blocked", reasons: ["ACCOUNT_MODEL_NOT_ACTIVE"] });
});
