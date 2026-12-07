import assert from "node:assert/strict";
import { test } from "node:test";
import { digestJson } from "@noitra/admission";
import { sealRegistryObservationV1 } from "../src/index.js";
import { createRegistryProviderPartitionCandidateBundleV1 } from "../src/provider-partition-candidate-bundle.js";

const providerId = "10000000-0000-4000-8000-000000000001";
const identityId = "20000000-0000-4000-8000-000000000001";
const observationId = "30000000-0000-4000-8000-000000000001";
const modelId = "openai/gpt-oss-20b";
const scopeDigest = "a".repeat(64);
const responseDigest = "b".repeat(64);
const fetchedAtUtc = "2026-12-06T12:00:00.000Z";
const verifiedUri = "https://api.groq.com/openai/v1/models";

function validInput() {
  const observation = sealRegistryObservationV1({
    schemaVersion: 1,
    id: observationId,
    providerId,
    sourceId: "groq.models.v1",
    scopeDigest,
    sourceType: "inventory",
    verifiedUri,
    fetchedAtUtc,
    effectiveTime: { precision: "unknown", sourceText: null },
    capturedPayloadDigest: responseDigest,
    privateCaptureRef: "candidate-fixture/evidence-1",
    parserRevision: "groq.models.v1",
    authority: "official_structured",
    coverageStatus: "complete",
    coverageDigest: scopeDigest,
    recordedAtUtc: fetchedAtUtc,
  });
  assert.ok(observation);

  const candidate = {
    schemaVersion: 1 as const,
    providerKey: "groq",
    sourceManifestId: "40000000-0000-4000-8000-000000000001",
    sourceKey: "groq.models.v1",
    sourceScopeDigest: scopeDigest,
    parserRevision: "groq.models.v1",
    modelId,
    displayName: modelId,
    lifecycle: "active" as const,
    evidence: [{ observationId, responseDigest, verifiedUri, fetchedAtUtc }],
    disposition: "candidate_only" as const,
  };

  return {
    schemaVersion: 1 as const,
    providerId,
    providerKey: "groq",
    inventoryScopeDigest: scopeDigest,
    inventoryObservationIds: [observationId],
    expectedModelIdentities: [{ schemaVersion: 1 as const, id: identityId, providerId, familyId: null, providerModelId: modelId }],
    inventoryCandidates: [{ modelIdentityId: identityId, candidateDigest: digestJson(candidate), candidate }],
    observations: [observation],
    routeCandidates: [],
  };
}

test("provider-neutral partition preflight returns candidate-only output for valid direct BYOK evidence", () => {
  const result = createRegistryProviderPartitionCandidateBundleV1(validInput());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.bundle.authority, "candidate_only_no_route_authority");
  assert.equal(result.bundle.expectedModelCount, 1);
  assert.equal(result.bundle.routeCandidateCount, 0);
  assert.equal(result.bundle.providedIdentityRouteCoverage, "partial");
  assert.deepEqual(result.bundle.uncoveredProvidedModelIdentityIds, [identityId]);
});

test("provider-neutral partition preflight rejects inventory evidence bound to another model identity", () => {
  const input = validInput();
  input.inventoryCandidates[0]!.candidate = { ...input.inventoryCandidates[0]!.candidate, modelId: "different-model" };
  const result = createRegistryProviderPartitionCandidateBundleV1(input);
  assert.deepEqual(result, { ok: false, reason: "IDENTITY_SET_INVALID" });
});

test("provider-neutral partition preflight rejects an observation payload digest mismatch", () => {
  const input = validInput();
  input.observations[0] = { ...input.observations[0]!, capturedPayloadDigest: "c".repeat(64) };
  const result = createRegistryProviderPartitionCandidateBundleV1(input);
  assert.deepEqual(result, { ok: false, reason: "OBSERVATION_SET_INVALID" });
});
