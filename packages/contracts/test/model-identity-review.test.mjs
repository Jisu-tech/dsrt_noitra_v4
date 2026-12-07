import assert from "node:assert/strict";
import test from "node:test";
import { RegistryModelIdentityReviewPageV1 } from "../dist/v1/model-identity-review.js";

const digest = "a".repeat(64);
const workspaceId = "9b77aed9-04cb-44b2-8a1e-f72757eb1f2c";
const scan = {
  syncJobId: "fdc76aa9-d51a-47a2-a055-05da0eb1dcb9",
  scanFence: "1",
  manifestId: "89330af1-5f79-4e51-b3ba-9da82a076a74",
  sourceKey: "groq.public-models",
  parserRevision: "groq.public-models.html.v1",
  sourceDigest: digest,
  candidateSetDigest: digest,
  candidateCount: 1,
  identityCount: 1,
  completedAtUtc: "2026-12-06T12:00:00Z",
  reviewedAtUtc: null,
};

test("Groq inventory is a valid identity review source with no route authority", () => {
  const result = RegistryModelIdentityReviewPageV1.safeParse({
    schemaVersion: 1,
    workspaceId,
    status: "pending",
    scan,
    entries: [{
      modelId: "openai/gpt-oss-20b",
      displayName: "GPT OSS 20B",
      lifecycle: "unknown",
      candidateDigest: digest,
      evidence: [{
        observationId: "259bb030-a15c-4e18-b558-e63a2a7c3528",
        responseDigest: digest,
        verifiedUri: "https://console.groq.com/docs/models",
        fetchedAtUtc: "2026-12-06T12:00:00Z",
      }],
    }],
    routeAuthorityGranted: false,
  });
  assert.equal(result.success, true);
});

test("identity review rejects a parser revision from a different source", () => {
  const result = RegistryModelIdentityReviewPageV1.safeParse({
    schemaVersion: 1,
    workspaceId,
    status: "pending",
    scan: { ...scan, parserRevision: "openrouter.models.v1" },
    entries: [{
      modelId: "openai/gpt-oss-20b",
      displayName: "GPT OSS 20B",
      lifecycle: "unknown",
      candidateDigest: digest,
      evidence: [{
        observationId: "259bb030-a15c-4e18-b558-e63a2a7c3528",
        responseDigest: digest,
        verifiedUri: "https://console.groq.com/docs/models",
        fetchedAtUtc: "2026-12-06T12:00:00Z",
      }],
    }],
    routeAuthorityGranted: false,
  });
  assert.equal(result.success, false);
});
