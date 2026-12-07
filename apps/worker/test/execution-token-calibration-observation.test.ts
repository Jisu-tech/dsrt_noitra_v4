import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1, MODEL_GENERATE_OPERATION_V1 } from "@noitra/contracts/v1";
import { PROVIDER_REQUEST_SERIALIZER_REVISION_V1, sealExecutionRequestProofV1 } from "@noitra/execution";
import { deriveExecutionTokenCalibrationObservationV1 } from "../src/execution-token-calibration-observation.js";

test("calibrates Groq proxy token estimates only against a matching provider usage receipt", () => {
  const attemptId = randomUUID();
  const requestedModelId = "llama-3.3-70b-versatile";
  const requestPayloadDigest = "1".repeat(64);
  const providerId = randomUUID();
  const deploymentRevisionId = randomUUID();
  const proof = sealExecutionRequestProofV1({
    schemaVersion: 1,
    workspaceId: randomUUID(), runId: randomUUID(), laneId: randomUUID(), attemptId,
    nodeId: "model_node", bindingGeneration: 1, attemptOrdinal: 1,
    adapterRevision: GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1,
    providerId, modelIdentityId: randomUUID(), requestedModelId,
    operation: MODEL_GENERATE_OPERATION_V1,
    dataPolicyDigest: "2".repeat(64), dataClassificationDigest: "3".repeat(64),
    requiredDataClasses: ["workspace_private"], endpointConfigDigest: "4".repeat(64),
    deploymentRevisionId, routeBindingDigest: "5".repeat(64),
    credentialSourceKind: "byok_entitlement", credentialEpoch: "1",
    requestPayloadDigest, requestPayloadBytes: 512, maxRequestPayloadBytes: 16_384,
    inputTokenUpperBound: 1024, maxInputTokens: 2048, reservedOutputTokens: 128,
    maxOutputTokens: 256, contextWindowTokens: 8192,
    tokenCountMethod: "empirical_calibrated_upper_bound", tokenCountMethodRevision: "calibration-v1",
    tokenizerRevision: "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken",
    tokenCountEvidenceDigest: "6".repeat(64), outputSchemaDigest: null,
    outputSchemaValidatorRevision: null, allowedOutputBytes: 16_384, allowedOutputTokens: 256,
    deadlineUtc: new Date(Date.now() + 60_000).toISOString(), createdAtUtc: new Date().toISOString(),
  });
  assert.ok(proof);

  const usageSource = {
    schemaVersion: 1 as const,
    attemptId,
    sourceObservationDigests: ["7".repeat(64)],
    components: [{
      observationKey: "usage-1", providerCategory: "prompt_tokens",
      canonicalCategory: "input_tokens" as const, amount: "12", sequence: 1,
    }],
  };
  const usageBody = { ...usageSource, inputTokens: 12, sourceDigest: digestJson(usageSource) };
  const providerUsage = { ...usageBody, digest: digestJson(usageBody) };
  const estimate = {
    schemaVersion: 1,
    assurance: "local_estimate_requires_calibration",
    apiSurface: "groq_chat_completions_json_v1",
    requestedModelId,
    serializerRevision: PROVIDER_REQUEST_SERIALIZER_REVISION_V1,
    tokenizerRevision: "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken",
    tokenizerMode: "cross_provider_proxy_tiktoken",
    modalities: ["text"],
    inputTokenEstimate: 15,
    requestPayloadDigest,
  };

  const result = deriveExecutionTokenCalibrationObservationV1({
    requestProof: proof,
    routeRevision: "groq-route-r1",
    apiSurface: "groq_chat_completions_json_v1",
    estimate,
    providerUsage,
    observedModelMatchesRequest: true,
    observedAtUtc: new Date().toISOString(),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) {
    assert.equal(result.profile.apiSurface, "groq_chat_completions_json_v1");
    assert.equal(result.observation.localInputTokenEstimate, 15);
    assert.equal(result.observation.providerReportedInputTokens, 12);
  }
});
