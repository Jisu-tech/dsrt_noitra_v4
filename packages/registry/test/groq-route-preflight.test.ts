import assert from "node:assert/strict";
import test from "node:test";
import { preflightOwnerSelectedGroqRouteV1 } from "../src/groq-route-preflight.js";

const nowUtc = "2026-12-07T12:00:00.000Z";
const modelId = "openai/gpt-oss-20b";
const accountModel = { modelId, lifecycle: "active" };
function modelFacts(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    providerKey: "groq",
    sourceManifestId: "4f9b8927-8aa2-4db2-8f8a-5e8ae456c165",
    sourceKey: "groq.public-model-facts",
    sourceScopeDigest: "a".repeat(64),
    parserRevision: "groq.public-model-facts.html.v1",
    modelId,
    displayName: "GPT OSS 20B",
    publicDocumentationClaims: {
      inputUsdPerMillionTokens: "0.17",
      cachedInputUsdPerMillionTokens: "0.09",
      outputUsdPerMillionTokens: "0.36",
      contextWindowTokens: 131072,
      maxOutputTokens: 65536,
      currency: "USD",
    },
    evidence: [{ observationId: "2d350838-08bc-4f20-9c54-c4e3b7355b3b",
      responseDigest: "b".repeat(64), verifiedUri: `https://console.groq.com/docs/model/${modelId}`,
      fetchedAtUtc: "2026-12-07T11:55:00.000Z" }],
    disposition: "candidate_only_no_route_authority",
    ...overrides,
  };
}

function endpointFacts(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    providerKey: "groq",
    sourceManifestId: "4f9b8927-8aa2-4db2-8f8a-5e8ae456c165",
    sourceKey: "groq.public-api-reference",
    sourceScopeDigest: "c".repeat(64),
    parserRevision: "groq.api-reference.html.v1",
    operation: {
      method: "POST",
      endpointUrl: "https://api.groq.com/openai/v1/chat/completions",
      path: "/openai/v1/chat/completions",
      requiredModelField: "model",
      requestMessagesField: "messages",
      nonStreamingJsonResponse: true,
      returnedModelIdentity: true,
      returnedTokenUsage: true,
    },
    evidence: { observationId: "6d12ade6-e5e8-4224-8973-8ee233e84db4", responseDigest: "d".repeat(64),
      verifiedUri: "https://console.groq.com/docs/api-reference", fetchedAtUtc: "2026-12-07T11:55:00.000Z" },
    disposition: "candidate_only_no_route_authority",
    ...overrides,
  };
}

test("fresh selected Groq facts match the fixed JSON adapter and remain non-authoritative", () => {
  const result = preflightOwnerSelectedGroqRouteV1({ selectedModelId: modelId, accountModel,
    modelFacts: modelFacts(), endpointFacts: endpointFacts(), nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.equal(result.status, "candidate_facts_ready");
  if (result.status !== "candidate_facts_ready") return;
  assert.equal(result.endpointProfile, "groq_chat_completions_json_v1");
  assert.equal(result.endpointUrl, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(result.requestScope, "text_input_json_output");
  assert.equal(result.contextLimitTokens, 131072);
  assert.equal(result.outputLimitTokens, 65536);
  assert.deepEqual(result.tokenPricesUsdPerToken, {
    input: "0.00000017", output: "0.00000036", cachedInput: "0.00000009",
  });
  assert.equal(result.routeAuthorityGranted, false);
  assert.equal(result.endpointSourceEvidence.verifiedUri, "https://console.groq.com/docs/api-reference");
});

test("model identity and prices alone do not clear an undocumented endpoint preflight", () => {
  const result = preflightOwnerSelectedGroqRouteV1({ selectedModelId: modelId, accountModel,
    modelFacts: modelFacts(), nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.deepEqual(result, { status: "blocked", reasons: ["ENDPOINT_FACTS_NOT_SOURCE_BOUND"] });
});

test("blocks stale, mismatched, inactive, and non-source-bound route facts", () => {
  const result = preflightOwnerSelectedGroqRouteV1({ selectedModelId: modelId,
    accountModel: { modelId, lifecycle: "unknown" },
    modelFacts: { ...modelFacts(), modelId: "another/model", evidence: [{ ...modelFacts().evidence[0],
      verifiedUri: "https://example.com/model" , fetchedAtUtc: "2026-12-07T11:00:00.000Z" }] },
    endpointFacts: endpointFacts(),
    nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.deepEqual(result, { status: "blocked", reasons: ["ACCOUNT_MODEL_NOT_ACTIVE",
    "MODEL_FACTS_NOT_SOURCE_BOUND", "MODEL_FACTS_STALE", "MODEL_FACT_MODEL_MISMATCH"] });
});

test("account visibility and public facts never substitute for exact model matching", () => {
  const result = preflightOwnerSelectedGroqRouteV1({ selectedModelId: "different/model", accountModel,
    modelFacts: modelFacts(), nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.deepEqual(result, { status: "blocked", reasons: ["ACCOUNT_MODEL_MISMATCH", "ENDPOINT_FACTS_NOT_SOURCE_BOUND",
    "MODEL_FACTS_NOT_SOURCE_BOUND", "MODEL_FACT_MODEL_MISMATCH"] });
});

test("rejects implausibly large token-price claims without rounding them", () => {
  const facts = modelFacts({ publicDocumentationClaims: { ...modelFacts().publicDocumentationClaims,
    inputUsdPerMillionTokens: "9999999999999" } });
  const result = preflightOwnerSelectedGroqRouteV1({ selectedModelId: modelId, accountModel,
    modelFacts: facts, endpointFacts: endpointFacts(), nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.deepEqual(result, { status: "blocked", reasons: ["TOKEN_PRICE_INVALID"] });
});

test("rejects a stale endpoint reference even when model facts remain fresh", () => {
  const facts = endpointFacts({ evidence: { ...endpointFacts().evidence, fetchedAtUtc: "2026-12-07T10:00:00.000Z" } });
  const result = preflightOwnerSelectedGroqRouteV1({ selectedModelId: modelId, accountModel,
    modelFacts: modelFacts(), endpointFacts: facts, nowUtc, maxSourceAgeMs: 10 * 60_000 });
  assert.deepEqual(result, { status: "blocked", reasons: ["ENDPOINT_FACTS_STALE"] });
});
