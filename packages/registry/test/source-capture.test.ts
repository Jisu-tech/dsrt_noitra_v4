import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { captureRegistrySourcePagesV1, RegistrySourceCaptureErrorV1 } from "../src/source-capture.js";

const providerId = randomUUID();
const scope = "a".repeat(64);

function manifest(overrides: Record<string, unknown> = {}) {
  const body = {
    schemaVersion: 1 as const, id: randomUUID(), providerId, sourceKey: "groq.public-models",
    revision: "groq-public-models-2026-12", approvalState: "approved" as const,
    host: "console.groq.com", paths: ["/docs/models"], credentialRole: null,
    responseSchemaRevision: "groq.public-models.html.v1", coverageScopeDigest: scope,
    pagination: { kind: "none" as const }, requestTimeoutMs: 1_000, maxPages: 1, maxDecodedBytes: 1_000_000,
    ...overrides,
  };
  return { ...body, manifestDigest: digestJson(body) };
}

const html = "<!doctype html><html><body><table><tr><td><div id=\"openai/gpt-oss-20b\"><a href=\"/docs/model/openai/gpt-oss-20b\"><img alt=\"OpenAI\"/>GPT OSS 20B</a><span class=\"font-mono text-xs\">openai/gpt-oss-20b</span></div></td></tr></table></body></html>";

test("Groq public HTML capture is pinned to the single official model page and records exact bytes", async () => {
  let requestUrl = "";
  let accept = "";
  const pages = await captureRegistrySourcePagesV1({
    manifest: manifest(),
    fetchImpl: async (input, init) => {
      requestUrl = String(input);
      accept = new Headers(init?.headers).get("accept") ?? "";
      return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  assert.equal(requestUrl, "https://console.groq.com/docs/models");
  assert.equal(accept, "text/html");
  assert.equal(pages.length, 1);
  assert.equal(new TextDecoder().decode(pages[0]!.bodyBytes), html);
});

test("Groq HTML parser revision cannot be redirected to another host or path", async () => {
  let requests = 0;
  const fetchImpl = async () => { requests += 1; return new Response(html); };
  await assert.rejects(captureRegistrySourcePagesV1({ manifest: manifest({ host: "example.com" }), fetchImpl }),
    (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_MANIFEST_INVALID");
  await assert.rejects(captureRegistrySourcePagesV1({ manifest: manifest({ paths: ["/docs/model/openai/gpt-oss-20b"] }), fetchImpl }),
    (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_MANIFEST_INVALID");
  assert.equal(requests, 0);
});

test("Groq model-facts capture permits one exact model-detail path only", async () => {
  let requestUrl = "";
  const detailPath = "/docs/model/openai/gpt-oss-20b";
  const detailManifest = manifest({ sourceKey: "groq.public-model-facts", revision: "groq-model-facts-2026-12",
    paths: [detailPath], responseSchemaRevision: "groq.public-model-facts.html.v1" });
  const pages = await captureRegistrySourcePagesV1({
    manifest: detailManifest,
    fetchImpl: async (input) => {
      requestUrl = String(input);
      return new Response("<!doctype html><html><body><h1>GPT OSS 20B</h1><h3>PRICING</h3><div>Input $0.17 Output $0.36</div><hr/><h3>LIMITS</h3><div>CONTEXT WINDOW 131,072 MAX OUTPUT TOKENS 65,536</div></body></html>",
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  assert.equal(requestUrl, `https://console.groq.com${detailPath}`);
  assert.equal(pages.length, 1);
  await assert.rejects(captureRegistrySourcePagesV1({
    manifest: manifest({ sourceKey: "groq.public-model-facts", revision: "groq-model-facts-2026-12",
      paths: ["/docs/models"], responseSchemaRevision: "groq.public-model-facts.html.v1" }),
    fetchImpl: async () => { throw new Error("must not fetch invalid scope"); },
  }), (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_MANIFEST_INVALID");
  await assert.rejects(captureRegistrySourcePagesV1({
    manifest: detailManifest,
    fetchImpl: async () => new Response("<!doctype html><html><body><h1>GPT OSS 20B</h1><table></table></body></html>",
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
  }), (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_HTML_INVALID");
});

test("Groq API-reference capture accepts only the exact chat API reference document", async () => {
  const sourceManifest = manifest({ sourceKey: "groq.public-api-reference", revision: "groq-api-reference-v1",
    paths: ["/docs/api-reference"], responseSchemaRevision: "groq.api-reference.html.v1" });
  const body = "<!doctype html><html><body><h1>API Reference</h1><p><span>POST</span><span>https://api.groq.com/openai/v1/chat/completions</span></p>"
    + "<p>messages array Required model string Required stream boolean or null Optional Defaults to false</p></body></html>";
  const pages = await captureRegistrySourcePagesV1({ manifest: sourceManifest,
    fetchImpl: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("accept"), "text/html");
      return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    } });
  assert.equal(pages[0]?.verifiedUri, "https://console.groq.com/docs/api-reference");
  await assert.rejects(captureRegistrySourcePagesV1({
    manifest: manifest({ sourceKey: "groq.public-api-reference", revision: "groq-api-reference-v1",
      paths: ["/docs/models"], responseSchemaRevision: "groq.api-reference.html.v1" }),
    fetchImpl: async () => { throw new Error("must not fetch an unapproved API path"); },
  }), (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_MANIFEST_INVALID");
  await assert.rejects(captureRegistrySourcePagesV1({ manifest: sourceManifest,
    fetchImpl: async () => new Response("<html><body>wrong endpoint</body></html>",
      { status: 200, headers: { "content-type": "text/html" } }) }),
  (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_HTML_INVALID");
});

test("Groq public source requires HTML and rejects a redirect without following it", async () => {
  await assert.rejects(captureRegistrySourcePagesV1({
    manifest: manifest(), fetchImpl: async () => new Response(JSON.stringify({ data: [] }),
      { status: 200, headers: { "content-type": "application/json" } }),
  }), (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_CONTENT_TYPE_REJECTED");
  await assert.rejects(captureRegistrySourcePagesV1({
    manifest: manifest(), fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://example.com" } }),
  }), (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_REDIRECT_REJECTED");
  await assert.rejects(captureRegistrySourcePagesV1({
    manifest: manifest(), fetchImpl: async () => new Response("<html><body>no model table</body></html>",
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
  }), (error: unknown) => error instanceof RegistrySourceCaptureErrorV1 && error.code === "SOURCE_HTML_INVALID");
});

test("JSON registry sources retain JSON accept and validation", async () => {
  let accept = "";
  const body = { data: [{ id: "model-1" }] };
  const bodyManifest = manifest({ sourceKey: "groq.models.v1", responseSchemaRevision: "groq.models.v1",
    host: "api.groq.com", paths: ["/openai/v1/models"] });
  const pages = await captureRegistrySourcePagesV1({
    manifest: bodyManifest,
    fetchImpl: async (_input, init) => {
      accept = new Headers(init?.headers).get("accept") ?? "";
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(accept, "application/json");
  assert.equal(pages.length, 1);
});
