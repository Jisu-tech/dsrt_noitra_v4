import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { parseRegistryGroqEndpointFactsCaptureV1, RegistryGroqEndpointFactsParseErrorV1 } from "../src/groq-endpoint-facts.js";

const providerId = randomUUID();
const manifestId = randomUUID();
const scopeDigest = "a".repeat(64);
const fetchedAtUtc = "2026-12-07T12:00:00.000Z";
const html = "<!doctype html><html><body><h1>API Reference</h1><h2>Create chat completion</h2>"
  + "POST https://api.groq.com/openai/v1/chat/completions Request Body messages array Required model string Required "
  + "stream boolean or null Optional Defaults to false Response Object model string usage object Example Response "
  + '{"model":"openai/gpt-oss-20b","usage":{"prompt_tokens":1,"completion_tokens":2}}'
  + "</body></html>";
const bodyBytes = new TextEncoder().encode(html);
const responseDigest = createHash("sha256").update(bodyBytes).digest("hex");
const manifestBody = {
  schemaVersion: 1 as const, id: manifestId, providerId, sourceKey: "groq.public-api-reference",
  revision: "groq-api-reference-v1", approvalState: "approved" as const,
  host: "console.groq.com", paths: ["/docs/api-reference"], credentialRole: null,
  responseSchemaRevision: "groq.api-reference.html.v1", coverageScopeDigest: scopeDigest,
  pagination: { kind: "none" as const }, requestTimeoutMs: 1_000, maxPages: 1, maxDecodedBytes: 1_000_000,
};
const manifest = { ...manifestBody, manifestDigest: digestJson(manifestBody) };
const page = {
  observationId: randomUUID(), bodyBytes,
  metadata: {
    schemaVersion: 1, providerId, sourceManifestId: manifestId, sourceKey: manifest.sourceKey,
    sourceScopeDigest: scopeDigest, pageIndex: 0, verifiedUri: "https://console.groq.com/docs/api-reference",
    requestCursorDigest: null, responseDigest, nextCursorDigest: null,
    responseSchemaRevision: manifest.responseSchemaRevision, fetchedAtUtc, decodedByteLength: bodyBytes.byteLength,
  },
};

test("Groq API reference parses into a source-bound candidate with exact endpoint and usage fields", () => {
  const candidate = parseRegistryGroqEndpointFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [page] });
  assert.equal(candidate.operation.endpointUrl, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(candidate.operation.returnedModelIdentity, true);
  assert.equal(candidate.operation.returnedTokenUsage, true);
  assert.equal(candidate.evidence.responseDigest, responseDigest);
  assert.equal(candidate.disposition, "candidate_only_no_route_authority");
});

test("Groq API reference parser rejects an altered response and wrong documentation path", () => {
  const tampered = { ...page, bodyBytes: new TextEncoder().encode(html.replace("prompt_tokens", "other_tokens")) };
  assert.throws(() => parseRegistryGroqEndpointFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [tampered] }),
    (error: unknown) => error instanceof RegistryGroqEndpointFactsParseErrorV1 && error.code === "CAPTURE_DIGEST_MISMATCH");
  const wrongPathBody = { ...manifestBody, paths: ["/docs/models"] };
  assert.throws(() => parseRegistryGroqEndpointFactsCaptureV1({
    manifest: { ...wrongPathBody, manifestDigest: digestJson(wrongPathBody) }, expectedProviderId: providerId, pages: [page],
  }), (error: unknown) => error instanceof RegistryGroqEndpointFactsParseErrorV1 && error.code === "MANIFEST_INVALID");
});

test("Groq API reference parser rejects documents missing usage evidence", () => {
  const incompleteBytes = new TextEncoder().encode(html.replace('"prompt_tokens":1,', "")
    .replace('"completion_tokens":2', '"other_tokens":2'));
  const incomplete = { ...page, bodyBytes: incompleteBytes, metadata: { ...page.metadata,
    decodedByteLength: incompleteBytes.byteLength, responseDigest: createHash("sha256").update(incompleteBytes).digest("hex") } };
  assert.throws(() => parseRegistryGroqEndpointFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [incomplete] }),
    (error: unknown) => error instanceof RegistryGroqEndpointFactsParseErrorV1 && error.code === "CAPTURE_SCHEMA_INVALID");
});

test("Groq API reference requires non-stream default and response identity inside the exact endpoint section", () => {
  for (const changed of [
    html.replace("stream boolean or null Optional Defaults to false", "stream boolean or null Optional"),
    html.replace('"model":"openai/gpt-oss-20b"', '"object":"chat.completion"'),
  ]) {
    const changedBytes = new TextEncoder().encode(changed);
    const changedPage = { ...page, bodyBytes: changedBytes, metadata: { ...page.metadata,
      decodedByteLength: changedBytes.byteLength, responseDigest: createHash("sha256").update(changedBytes).digest("hex") } };
    assert.throws(() => parseRegistryGroqEndpointFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [changedPage] }),
      (error: unknown) => error instanceof RegistryGroqEndpointFactsParseErrorV1 && error.code === "CAPTURE_SCHEMA_INVALID");
  }

  const decoyHtml = html.replace(/Response Object[\s\S]*?<\/body>/iu,
    'Response Object id string Example Response {"id":"x"}</body>')
    .replace("</body>", "POST https://api.groq.com/openai/v1/responses "
      + "Response Object model string usage object Example Response \"model\": \"x\" \"usage\": prompt_tokens completion_tokens</body>");
  const decoyBytes = new TextEncoder().encode(decoyHtml);
  const decoyPage = { ...page, bodyBytes: decoyBytes, metadata: { ...page.metadata,
    decodedByteLength: decoyBytes.byteLength, responseDigest: createHash("sha256").update(decoyBytes).digest("hex") } };
  assert.throws(() => parseRegistryGroqEndpointFactsCaptureV1({ manifest, expectedProviderId: providerId, pages: [decoyPage] }),
    (error: unknown) => error instanceof RegistryGroqEndpointFactsParseErrorV1 && error.code === "CAPTURE_SCHEMA_INVALID");
});
