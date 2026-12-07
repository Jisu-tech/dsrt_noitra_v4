import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { parseRegistryModelInventoryCaptureV1, RegistryModelInventoryParseErrorV1 } from "../src/source-model-inventory.js";

const providerId = randomUUID();
const scope = "b".repeat(64);
const fetchedAtUtc = "2026-12-06T12:00:00.000Z";
const html = "<!doctype html><html><body><table><tr><td><div id=\"openai/gpt-oss-20b\"><a href=\"/docs/model/openai/gpt-oss-20b\"><img alt=\"OpenAI\"/>GPT OSS 20B</a><span class=\"font-mono text-xs\">openai/gpt-oss-20b</span></div></td></tr><tr><td><div id=\"llama-3.3-70b-versatile\"><a href=\"/docs/model/llama-3.3-70b-versatile\">Llama 3.3 70B</a><span class=\"font-mono\">llama-3.3-70b-versatile</span></div></td></tr></table></body></html>";
const bodyBytes = new TextEncoder().encode(html);
const responseDigest = createHash("sha256").update(bodyBytes).digest("hex");
const manifestBody = {
  schemaVersion: 1 as const, id: randomUUID(), providerId, sourceKey: "groq.public-models",
  revision: "groq-public-models-2026-12", approvalState: "approved" as const,
  host: "console.groq.com", paths: ["/docs/models"], credentialRole: null,
  responseSchemaRevision: "groq.public-models.html.v1", coverageScopeDigest: scope,
  pagination: { kind: "none" as const }, requestTimeoutMs: 1_000, maxPages: 1, maxDecodedBytes: 1_000_000,
};
const manifest = { ...manifestBody, manifestDigest: digestJson(manifestBody) };
const page = {
  observationId: randomUUID(), bodyBytes,
  metadata: {
    schemaVersion: 1, providerId, sourceManifestId: manifest.id, sourceKey: manifest.sourceKey,
    sourceScopeDigest: scope, pageIndex: 0, verifiedUri: "https://console.groq.com/docs/models",
    requestCursorDigest: null, responseDigest, nextCursorDigest: null,
    responseSchemaRevision: manifest.responseSchemaRevision, fetchedAtUtc, decodedByteLength: bodyBytes.byteLength,
  },
};

test("Groq public model documentation yields sorted, unknown-lifecycle identity candidates only", () => {
  const output = parseRegistryModelInventoryCaptureV1({ manifest, expectedProviderId: providerId, pages: [page] });
  assert.deepEqual(output.map(({ modelId, displayName, lifecycle, disposition }) => ({ modelId, displayName, lifecycle, disposition })), [
    { modelId: "llama-3.3-70b-versatile", displayName: "Llama 3.3 70B", lifecycle: "unknown", disposition: "candidate_only" },
    { modelId: "openai/gpt-oss-20b", displayName: "GPT OSS 20B", lifecycle: "unknown", disposition: "candidate_only" },
  ]);
  assert.equal(output[1]!.evidence[0]!.responseDigest, responseDigest);
  assert.equal(output[1]!.evidence[0]!.verifiedUri, "https://console.groq.com/docs/models");
});

test("Groq documentation parser rejects ID, link, and text identity disagreement", () => {
  const mismatched = new TextEncoder().encode(html.replace("/docs/model/openai/gpt-oss-20b", "/docs/model/other-model"));
  const malformedPage = { ...page, bodyBytes: mismatched,
    metadata: { ...page.metadata, decodedByteLength: mismatched.byteLength,
      responseDigest: createHash("sha256").update(mismatched).digest("hex") } };
  assert.throws(() => parseRegistryModelInventoryCaptureV1({ manifest, expectedProviderId: providerId, pages: [malformedPage] }),
    (error: unknown) => error instanceof RegistryModelInventoryParseErrorV1 && error.code === "CAPTURE_SCHEMA_INVALID");
});

test("Groq documentation parser rejects wrong source scope, empty tables, and invalid UTF-8", () => {
  const wrongScopeBody = { ...manifestBody, paths: ["/docs/models/other"] };
  const wrongScope = { ...wrongScopeBody, manifestDigest: digestJson(wrongScopeBody) };
  assert.throws(() => parseRegistryModelInventoryCaptureV1({ manifest: wrongScope, expectedProviderId: providerId, pages: [page] }),
    (error: unknown) => error instanceof RegistryModelInventoryParseErrorV1 && error.code === "MANIFEST_INVALID");

  const emptyBytes = new TextEncoder().encode("<!doctype html><html><body><table></table></body></html>");
  const emptyPage = { ...page, bodyBytes: emptyBytes, metadata: { ...page.metadata,
    decodedByteLength: emptyBytes.byteLength, responseDigest: createHash("sha256").update(emptyBytes).digest("hex") } };
  assert.throws(() => parseRegistryModelInventoryCaptureV1({ manifest, expectedProviderId: providerId, pages: [emptyPage] }),
    (error: unknown) => error instanceof RegistryModelInventoryParseErrorV1 && error.code === "CAPTURE_SCHEMA_INVALID");

  const invalidBytes = new Uint8Array([0xc3, 0x28]);
  const invalidPage = { ...page, bodyBytes: invalidBytes, metadata: { ...page.metadata,
    decodedByteLength: invalidBytes.byteLength, responseDigest: createHash("sha256").update(invalidBytes).digest("hex") } };
  assert.throws(() => parseRegistryModelInventoryCaptureV1({ manifest, expectedProviderId: providerId, pages: [invalidPage] }),
    (error: unknown) => error instanceof RegistryModelInventoryParseErrorV1 && error.code === "CAPTURE_HTML_INVALID");
});
