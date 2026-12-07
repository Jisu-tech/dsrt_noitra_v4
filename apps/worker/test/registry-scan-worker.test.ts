import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { parseAndPersistRegistryGroqEndpointFactsV1, parseAndPersistRegistryGroqModelFactsV1,
  processOneRegistryScanJobV1 } from "../src/registry-scan-worker.js";

test("registry worker rejects credential-scoped manifests before provider network access", async () => {
  const jobId = randomUUID();
  const providerId = randomUUID();
  const workerId = randomUUID();
  const manifestId = randomUUID();
  const scope = "a".repeat(64);
  const manifestBody = {
    schemaVersion: 1 as const,
    id: manifestId,
    providerId,
    sourceKey: "groq.models.v1",
    revision: "reviewed-source-v1",
    approvalState: "approved" as const,
    host: "api.groq.com",
    paths: ["/openai/v1/models"],
    credentialRole: "provider.api_key",
    responseSchemaRevision: "groq.models.v1",
    coverageScopeDigest: scope,
    pagination: { kind: "none" as const },
    requestTimeoutMs: 1_000,
    maxPages: 1,
    maxDecodedBytes: 65_536,
  };
  const manifest = { ...manifestBody, manifestDigest: digestJson(manifestBody) };
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  const pool = {
    async query(sql: string, values: readonly unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("claim_registry_sync_job")) {
        return { rows: [{ job: { jobId, providerId, sourceScopeDigest: scope,
          slotAt: "2026-12-06T06:00:00Z", leaseOwner: workerId,
          leaseUntil: "2026-12-06T06:01:00Z", fence: "1", attempts: 1 } }] };
      }
      if (sql.includes("read_registry_scan_manifests")) return { rows: [{ manifests: [manifest] }] };
      if (sql.includes("fail_registry_sync_job")) return { rows: [{}] };
      if (sql.includes("renew_registry_sync_job")) return { rows: [{ lease: {
        schemaVersion: 1, jobId, leaseOwner: workerId, fence: "1", leaseUntilUtc: "2026-12-06T06:01:00Z",
      } }] };
      throw new Error("UNEXPECTED_QUERY");
    },
  };
  let providerFetches = 0;
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  globalThis.fetch = async () => { providerFetches += 1; throw new Error("UNEXPECTED_PROVIDER_FETCH"); };
  console.error = () => undefined;
  try {
    const processed = await processOneRegistryScanJobV1({
      pool: pool as never,
      workerId,
      signal: new AbortController().signal,
    });
    assert.equal(processed, true);
    assert.equal(providerFetches, 0);
    const failure = queries.find(({ sql }) => sql.includes("fail_registry_sync_job"));
    assert.ok(failure, "scanner records a terminally classified source failure");
    assert.equal(failure.values[3], "REGISTRY_SCAN_CREDENTIAL_SOURCE_UNSUPPORTED");
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test("registry worker persists Groq model facts only through the scan-bound candidate RPC", async () => {
  const providerId = randomUUID();
  const manifestId = randomUUID();
  const jobId = randomUUID();
  const workerId = randomUUID();
  const modelId = "openai/gpt-oss-20b";
  const path = `/docs/model/${modelId}`;
  const scope = "d".repeat(64);
  const manifestBody = {
    schemaVersion: 1 as const, id: manifestId, providerId, sourceKey: "groq.public-model-facts",
    revision: "groq-public-model-facts-test-v1", approvalState: "approved" as const,
    host: "console.groq.com", paths: [path], credentialRole: null,
    responseSchemaRevision: "groq.public-model-facts.html.v1", coverageScopeDigest: scope,
    pagination: { kind: "none" as const }, requestTimeoutMs: 1_000, maxPages: 1, maxDecodedBytes: 65_536,
  };
  const manifest = { ...manifestBody, manifestDigest: digestJson(manifestBody) };
  const bodyBytes = new TextEncoder().encode("<!doctype html><html><body><h1>GPT OSS 20B</h1><h3>PRICING</h3><div>Input $0.17 5.9M / $1 Cached Input $0.09 11M / $1 Output $0.36 2.8M / $1</div><hr/><h3>LIMITS</h3><div>CONTEXT WINDOW 131,072</div><hr/><div>MAX OUTPUT TOKENS 65,536</div><hr/></body></html>");
  const responseDigest = createHash("sha256").update(bodyBytes).digest("hex");
  const page = {
    schemaVersion: 1 as const, providerId, sourceManifestId: manifestId, sourceKey: manifest.sourceKey,
    sourceScopeDigest: scope, pageIndex: 0, verifiedUri: `https://console.groq.com${path}`,
    requestCursorDigest: null, responseDigest, nextCursorDigest: null,
    responseSchemaRevision: manifest.responseSchemaRevision, fetchedAtUtc: "2026-12-06T12:00:00.000Z",
    decodedByteLength: bodyBytes.byteLength, bodyBytes,
  };
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  const pool = { async query(sql: string, values: readonly unknown[] = []) {
    queries.push({ sql, values });
    return { rows: [{ receipt: { schemaVersion: 1, syncJobId: jobId, scanFence: "1", submitted: 1, inserted: 1, replayed: 0 } }] };
  } };
  const result = await parseAndPersistRegistryGroqModelFactsV1({
    pool: pool as never, jobId, workerId, fence: "1", manifest, providerId,
    pages: [{ page, observationId: randomUUID() }],
  });
  assert.equal(result.candidate.modelId, modelId);
  assert.equal(result.insertedCount, 1);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!.sql, /record_registry_groq_model_facts_candidates_v1/u);
  const submitted = JSON.parse(String(queries[0]!.values[3])) as Array<Record<string, unknown>>;
  assert.equal(submitted[0]?.disposition, "candidate_only_no_route_authority");
  assert.equal(submitted[0]?.modelId, modelId);
});

test("registry worker persists Groq API endpoint facts only through the scan-bound candidate RPC", async () => {
  const providerId = randomUUID(); const manifestId = randomUUID(); const jobId = randomUUID(); const workerId = randomUUID();
  const scope = "e".repeat(64);
  const manifestBody = {
    schemaVersion: 1 as const, id: manifestId, providerId, sourceKey: "groq.public-api-reference",
    revision: "groq-api-reference-test-v1", approvalState: "approved" as const,
    host: "console.groq.com", paths: ["/docs/api-reference"], credentialRole: null,
    responseSchemaRevision: "groq.api-reference.html.v1", coverageScopeDigest: scope,
    pagination: { kind: "none" as const }, requestTimeoutMs: 1_000, maxPages: 1, maxDecodedBytes: 65_536,
  };
  const manifest = { ...manifestBody, manifestDigest: digestJson(manifestBody) };
  const bodyBytes = new TextEncoder().encode("<!doctype html><html><body>POST https://api.groq.com/openai/v1/chat/completions "
    + "Request Body messages array Required model string Required stream boolean or null Optional Defaults to false "
    + "Response Object model string usage object Example Response "
    + '{"model":"openai/gpt-oss-20b","usage":{"prompt_tokens":1,"completion_tokens":2}}'
    + "</body></html>");
  const responseDigest = createHash("sha256").update(bodyBytes).digest("hex");
  const page = {
    schemaVersion: 1 as const, providerId, sourceManifestId: manifestId, sourceKey: manifest.sourceKey,
    sourceScopeDigest: scope, pageIndex: 0, verifiedUri: "https://console.groq.com/docs/api-reference",
    requestCursorDigest: null, responseDigest, nextCursorDigest: null,
    responseSchemaRevision: manifest.responseSchemaRevision, fetchedAtUtc: "2026-12-07T12:00:00.000Z",
    decodedByteLength: bodyBytes.byteLength, bodyBytes,
  };
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  const pool = { async query(sql: string, values: readonly unknown[] = []) {
    queries.push({ sql, values });
    return { rows: [{ receipt: { schemaVersion: 1, syncJobId: jobId, scanFence: "1", submitted: 1, inserted: 1, replayed: 0 } }] };
  } };
  const result = await parseAndPersistRegistryGroqEndpointFactsV1({ pool: pool as never, jobId, workerId, fence: "1",
    manifest, providerId, pages: [{ page, observationId: randomUUID() }] });
  assert.equal(result.insertedCount, 1);
  assert.match(queries[0]!.sql, /record_registry_groq_endpoint_facts_candidates_v1/u);
  const submitted = JSON.parse(String(queries[0]!.values[3])) as Array<Record<string, unknown>>;
  assert.equal(submitted[0]?.disposition, "candidate_only_no_route_authority");
});
