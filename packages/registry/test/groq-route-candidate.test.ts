import assert from "node:assert/strict";
import test from "node:test";
import { compileOwnerSelectedGroqRouteCandidateV1, sealRegistryObservationV1 } from "../src/index.js";

const nowUtc = "2026-12-07T12:00:00.000Z";
const modelId = "openai/gpt-oss-20b";
const modelObservationId = "2d350838-08bc-4f20-9c54-c4e3b7355b3b";
const endpointObservationId = "6d12ade6-e5e8-4224-8973-8ee233e84db4";
const modelUri = `https://console.groq.com/docs/model/${modelId}`;
const endpointUri = "https://console.groq.com/docs/api-reference";

function observation(input: { id: string; sourceId: string; uri: string; payloadDigest: string; providerId?: string }) {
  const value = sealRegistryObservationV1({
    schemaVersion: 1,
    id: input.id,
    providerId: input.providerId ?? "27cdfa25-5a1e-4d80-b099-1d0eb260f70c",
    sourceId: input.sourceId,
    scopeDigest: "a".repeat(64),
    sourceType: "documentation",
    verifiedUri: input.uri,
    fetchedAtUtc: "2026-12-07T11:55:00.000Z",
    effectiveTime: { precision: "instant", fromUtc: "2026-12-07T11:55:00.000Z", toUtc: null },
    capturedPayloadDigest: input.payloadDigest,
    privateCaptureRef: `registry-capture:${input.id}`,
    parserRevision: input.sourceId === "groq.public-model-facts"
      ? "groq.public-model-facts.html.v1"
      : "groq.api-reference.html.v1",
    authority: "official_structured",
    coverageStatus: "complete",
    coverageDigest: null,
    recordedAtUtc: "2026-12-07T11:56:00.000Z",
  });
  assert.ok(value, "fixture observation should satisfy the registry contract");
  return value;
}

const modelSource = observation({ id: modelObservationId, sourceId: "groq.public-model-facts", uri: modelUri, payloadDigest: "b".repeat(64) });
const endpointSource = observation({ id: endpointObservationId, sourceId: "groq.public-api-reference", uri: endpointUri, payloadDigest: "d".repeat(64) });
const preflight = {
  status: "candidate_facts_ready",
  providerKey: "groq",
  modelId,
  endpointProfile: "groq_chat_completions_json_v1",
  endpointUrl: "https://api.groq.com/openai/v1/chat/completions",
  requestScope: "text_input_json_output",
  contextLimitTokens: 131072,
  outputLimitTokens: 65536,
  tokenPricesUsdPerToken: { input: "0.00000017", output: "0.00000036", cachedInput: "0.00000009" },
  sourceEvidence: { observationId: modelObservationId, responseDigest: "b".repeat(64), verifiedUri: modelUri, fetchedAtUtc: modelSource.fetchedAtUtc },
  endpointSourceEvidence: { observationId: endpointObservationId, responseDigest: "d".repeat(64), verifiedUri: endpointUri, fetchedAtUtc: endpointSource.fetchedAtUtc },
  routeAuthorityGranted: false,
};
const baseInput = {
  schemaVersion: 1,
  providerId: "27cdfa25-5a1e-4d80-b099-1d0eb260f70c",
  modelIdentityId: "af0e0dd4-7907-4c65-b845-c6d7d87888f2",
  policyRevisionId: "c8327b30-3c9e-45b2-9838-33afcc2f717c",
  routePolicyDigest: "e".repeat(64),
  effectiveRegionScope: "us-east-1",
  preflight,
  observations: [modelSource, endpointSource],
  nowUtc,
  maxSourceAgeMs: 10 * 60_000,
};

test("compiles fresh source-bound exact-model facts into a bounded, candidate-only route", () => {
  const result = compileOwnerSelectedGroqRouteCandidateV1(baseInput);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.authority, "candidate_only_no_route_authority");
  assert.equal(result.routeCandidate.deployment.lifecycleState, "candidate");
  assert.equal(result.routeCandidate.endpointConfig.approvalState, "proposed");
  assert.equal(result.routeCandidate.tariff.state, "candidate");
  assert.equal(result.routeCandidate.capability.assertions.find((claim) => claim.capabilityId === "context_window_tokens")?.value?.kind, "integer");
  assert.deepEqual(result.routeCandidate.tariff.rates.map((rate) => rate.upperMicrosNumerator), ["90000", "170000", "360000"]);
});

test("malformed preflight is blocked as data instead of throwing", () => {
  assert.deepEqual(compileOwnerSelectedGroqRouteCandidateV1({ ...baseInput, preflight: { status: "candidate_facts_ready" } }),
    { ok: false, reason: "PREFLIGHT_NOT_READY" });
});

test("missing price evidence cannot be converted into a zero-cost route candidate", () => {
  const result = compileOwnerSelectedGroqRouteCandidateV1({
    ...baseInput,
    preflight: { ...preflight, tokenPricesUsdPerToken: { input: "0.00000017", output: "0.00000036" } },
  });
  assert.deepEqual(result, { ok: false, reason: "PREFLIGHT_NOT_READY" });
});

test("tampered and stale source evidence are rejected", () => {
  const tampered = compileOwnerSelectedGroqRouteCandidateV1({ ...baseInput,
    observations: [{ ...modelSource, capturedPayloadDigest: "f".repeat(64) }, endpointSource] });
  assert.deepEqual(tampered, { ok: false, reason: "OBSERVATION_SET_INVALID" });
  const stale = compileOwnerSelectedGroqRouteCandidateV1({ ...baseInput,
    nowUtc: "2026-12-07T12:20:00.000Z" });
  assert.deepEqual(stale, { ok: false, reason: "SOURCE_STALE" });
});

test("an endpoint observation from another source cannot satisfy the model fact pin", () => {
  const misbound = observation({ id: endpointObservationId, sourceId: "another.provider.docs", uri: endpointUri, payloadDigest: "d".repeat(64) });
  assert.deepEqual(compileOwnerSelectedGroqRouteCandidateV1({ ...baseInput, observations: [modelSource, misbound] }),
    { ok: false, reason: "SOURCE_BINDING_MISMATCH" });
});

test("observations from a different provider cannot be bound into this route candidate", () => {
  const foreign = observation({ id: modelObservationId, sourceId: "groq.public-model-facts", uri: modelUri,
    payloadDigest: "b".repeat(64), providerId: "f5988f0e-37f1-4453-8768-8ac36b133a42" });
  assert.deepEqual(compileOwnerSelectedGroqRouteCandidateV1({ ...baseInput, observations: [foreign, endpointSource] }),
    { ok: false, reason: "SOURCE_BINDING_MISMATCH" });
});

test("price bounds round upward when the source decimal cannot be represented exactly", () => {
  const result = compileOwnerSelectedGroqRouteCandidateV1({
    ...baseInput,
    preflight: { ...preflight, tokenPricesUsdPerToken: {
      input: "0.000000000000000001", output: "0.00000036", cachedInput: "0.00000009",
    } },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.routeCandidate.tariff.rates.find((rate) => rate.sku === "groq_input_token")?.upperMicrosNumerator, "1");
});
