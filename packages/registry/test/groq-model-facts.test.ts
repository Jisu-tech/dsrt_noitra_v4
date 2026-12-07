import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { parseRegistryGroqModelFactsCaptureV1, RegistryGroqModelFactsParseErrorV1 } from "../src/source-model-inventory.js";

const providerId = randomUUID();
const scope = "d".repeat(64);
const fetchedAtUtc = "2026-12-06T12:00:00.000Z";
const modelId = "openai/gpt-oss-20b";
const html = "<!doctype html><html><body><h1>GPT OSS 20B</h1><h3>PRICING</h3><div>Input $0.17 5.9M / $1 Cached Input $0.09 11M / $1 Output $0.36 2.8M / $1</div><hr/><h3>LIMITS</h3><div>CONTEXT WINDOW 131,072</div><hr/><div>MAX OUTPUT TOKENS 65,536</div><hr/></body></html>";
const bodyBytes = new TextEncoder().encode(html);
const responseDigest = createHash("sha256").update(bodyBytes).digest("hex");
const manifestBody = {
  schemaVersion: 1 as const, id: randomUUID(), providerId, sourceKey: "groq.public-model-facts",
  revision: "groq-model-facts-2026-12", approvalState: "approved" as const,
  host: "console.groq.com", paths: [`/docs/model/${modelId}`], credentialRole: null,
  responseSchemaRevision: "groq.public-model-facts.html.v1", coverageScopeDigest: scope,
  pagination: { kind: "none" as const }, requestTimeoutMs: 1_000, maxPages: 1, maxDecodedBytes: 1_000_000,
};
const manifest = { ...manifestBody, manifestDigest: digestJson(manifestBody) };
const page = {
  observationId: randomUUID(), bodyBytes,
  metadata: {
    schemaVersion: 1, providerId, sourceManifestId: manifest.id, sourceKey: manifest.sourceKey,
    sourceScopeDigest: scope, pageIndex: 0, verifiedUri: `https://console.groq.com/docs/model/${modelId}`,
    requestCursorDigest: null, responseDigest, nextCursorDigest: null,
    responseSchemaRevision: manifest.responseSchemaRevision, fetchedAtUtc, decodedByteLength: bodyBytes.byteLength,
  },
};

test("Groq public model details become raw-priced, source-bound candidate facts only", () => {
  const candidate = parseRegistryGroqModelFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [page] });
  assert.equal(candidate.modelId, modelId);
  assert.equal(candidate.displayName, "GPT OSS 20B");
  assert.deepEqual(candidate.publicDocumentationClaims, {
    inputUsdPerMillionTokens: "0.17",
    cachedInputUsdPerMillionTokens: "0.09",
    outputUsdPerMillionTokens: "0.36",
    contextWindowTokens: 131_072,
    maxOutputTokens: 65_536,
    currency: "USD",
  });
  assert.equal(candidate.disposition, "candidate_only_no_route_authority");
  assert.equal(candidate.evidence[0]!.responseDigest, responseDigest);
});

test("Groq model facts reject incomplete pages, missing prices, and mismatched source identity", () => {
  const shortBytes = new TextEncoder().encode("<!doctype html><html><body><h1>GPT OSS 20B</h1></body></html>");
  const incomplete = { ...page, bodyBytes: shortBytes, metadata: { ...page.metadata,
    decodedByteLength: shortBytes.byteLength, responseDigest: createHash("sha256").update(shortBytes).digest("hex") } };
  assert.throws(() => parseRegistryGroqModelFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [incomplete] }),
    (error: unknown) => error instanceof RegistryGroqModelFactsParseErrorV1 && error.code === "CAPTURE_SCHEMA_INVALID");
  assert.throws(() => parseRegistryGroqModelFactsCaptureV1({ manifest, expectedProviderId: randomUUID(), pages: [page] }),
    (error: unknown) => error instanceof RegistryGroqModelFactsParseErrorV1 && error.code === "PROVIDER_BINDING_MISMATCH");
});

test("Groq model facts reject a page whose captured bytes differ from its source digest", () => {
  const tampered = { ...page, bodyBytes: new TextEncoder().encode(html.replace("$0.17", "$9.99")) };
  assert.throws(() => parseRegistryGroqModelFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [tampered] }),
    (error: unknown) => error instanceof RegistryGroqModelFactsParseErrorV1 && error.code === "CAPTURE_DIGEST_MISMATCH");
});
