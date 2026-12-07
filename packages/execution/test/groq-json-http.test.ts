import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import {
  COHERE_CHAT_V2_ADAPTER_REVISION_V1,
  GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1,
  MODEL_GENERATE_OPERATION_V1,
} from "@noitra/contracts/v1";
import {
  buildProviderRequestPayloadV1,
  executeCohereChatV2OnceV1,
  executeGroqChatCompletionsOnceV1,
  sealExecutionRequestProofV1,
  sealExecutionTokenCountEvidenceV1,
} from "../src/index.js";

const uuid = () => randomUUID();

function fixture(apiSurface: "groq_chat_completions_json_v1" | "cohere_chat_v2_sse_v1" = "groq_chat_completions_json_v1") {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const later = (ms: number) => new Date(nowMs + ms).toISOString();
  const ids = {
    workspaceId: uuid(), runId: uuid(), laneId: uuid(), attemptId: uuid(), workerId: uuid(), permitId: uuid(),
    providerId: uuid(), modelIdentityId: uuid(), deploymentRevisionId: uuid(), credentialLeaseId: uuid(),
    allocationId: uuid(),
  };
  const nodeId = "model_node";
  const isGroq = apiSurface === "groq_chat_completions_json_v1";
  const requestedModelId = isGroq ? "openai/gpt-oss-20b" : "command-r-plus-08-2024";
  const dataPolicyDigest = "1".repeat(64);
  const dataClassificationDigest = "2".repeat(64);
  const endpointOrigin = isGroq ? "https://api.groq.com" : "https://api.cohere.com";
  const endpointPath = isGroq ? "/openai/v1/chat/completions" : "/v2/chat";
  const adapterRevision = isGroq ? GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1 : COHERE_CHAT_V2_ADAPTER_REVISION_V1;
  const routePolicyDigest = "3".repeat(64);
  const endpointBody = {
    schemaVersion: 1 as const,
    configKey: isGroq ? "groq-json-v1" : "cohere-chat-v2-v1",
    providerId: ids.providerId,
    surfaceId: apiSurface,
    endpointOrigin,
    endpointPath,
    host: isGroq ? "api.groq.com" : "api.cohere.com",
    allowedPathPrefixes: isGroq ? ["/openai/v1"] : ["/v2"],
    routePolicyDigest,
    approvalState: "approved" as const,
  };
  const registryConfig = { ...endpointBody, configDigest: digestJson(endpointBody) };
  const payloadResult = buildProviderRequestPayloadV1({
    schemaVersion: 1,
    apiSurface,
    requestedModelId,
    reservedOutputTokens: 16,
    maxOutputTokens: 32,
    maxRequestPayloadBytes: 16_384,
    prompt: {
      schemaVersion: 1,
      systemText: "Reply in one sentence.",
      messages: [{ role: "user", content: "Give a short greeting." }],
    },
  });
  assert.equal(payloadResult.ok, true);
  if (!payloadResult.ok) throw new Error(payloadResult.reason);

  const tokenCountEvidence = sealExecutionTokenCountEvidenceV1({
    schemaVersion: 1,
    requestPayloadDigest: payloadResult.sha256,
    method: "empirical_calibrated_upper_bound",
    methodRevision: "test-calibration-v1",
    tokenizerRevision: "proxy-tokenizer-v1",
    inputTokenUpperBound: 48,
    maxInputTokens: 1024,
    reservedOutputTokens: 16,
    maxOutputTokens: 32,
    contextWindowTokens: 4096,
    measuredAtUtc: new Date(nowMs - 100).toISOString(),
    validUntilUtc: later(30_000),
  });
  assert.ok(tokenCountEvidence);

  const routeNode = {
    nodeId,
    executionKind: "model" as const,
    dataPolicyDigest,
    dataClassificationDigest,
    requiredDataClasses: ["workspace_private"],
    allowedDataClasses: ["workspace_private"],
    routeOptionId: "groq-route-option-v1",
    adapterRevision,
    routeRevision: "route-revision-1",
    deploymentRevisionId: ids.deploymentRevisionId,
    capabilityRevisionId: uuid(),
    tariffRevisionId: uuid(),
    routeControlEpoch: 1,
    credentialSourceKind: "byok_entitlement" as const,
    operation: MODEL_GENERATE_OPERATION_V1,
    grantRef: uuid(),
    credentialEpoch: "1",
    inputUpper: "1024",
    outputUpper: "32",
    attemptMax: 1,
    deadlineUtc: later(30_000),
    requiredGateIds: [],
  };
  const bindingBody = {
    schemaVersion: 1 as const,
    mode: "work" as const,
    lane: "noitra" as const,
    intakeDigest: "4".repeat(64),
    dataPolicyDigest,
    dataClassificationDigest,
    requiredDataClasses: ["workspace_private"],
    planDigest: "5".repeat(64),
    catalogDigest: "6".repeat(64),
    routeDecisionDigest: "7".repeat(64),
    policyRevision: "policy-revision-1",
    costModelRevision: "cost-model-revision-1",
    qualityEvidenceRefs: [],
    selectionBasis: "upper_bound" as const,
    stageGeneration: 1,
    allocationSetDigest: "8".repeat(64),
    tokensAndCharges: [{
      allocationId: ids.allocationId,
      accountRef: "workspace-account",
      resource: "token" as const,
      windowRef: "daily-window",
      upper: "48",
      evidenceIds: ["budget-evidence-1"],
      nodeAllocations: [{ nodeId, upper: "48" }],
    }],
    nodes: [routeNode],
  };
  const routeBinding = { ...bindingBody, digest: digestJson(bindingBody) };
  const proof = sealExecutionRequestProofV1({
    schemaVersion: 1,
    workspaceId: ids.workspaceId,
    runId: ids.runId,
    laneId: ids.laneId,
    attemptId: ids.attemptId,
    nodeId,
    bindingGeneration: 1,
    attemptOrdinal: 1,
    adapterRevision,
    providerId: ids.providerId,
    modelIdentityId: ids.modelIdentityId,
    requestedModelId,
    operation: MODEL_GENERATE_OPERATION_V1,
    dataPolicyDigest,
    dataClassificationDigest,
    requiredDataClasses: ["workspace_private"],
    endpointConfigDigest: registryConfig.configDigest,
    deploymentRevisionId: ids.deploymentRevisionId,
    routeBindingDigest: routeBinding.digest,
    credentialSourceKind: "byok_entitlement",
    credentialEpoch: "1",
    requestPayloadDigest: payloadResult.sha256,
    requestPayloadBytes: payloadResult.byteLength,
    maxRequestPayloadBytes: 16_384,
    inputTokenUpperBound: 48,
    maxInputTokens: 1024,
    reservedOutputTokens: 16,
    maxOutputTokens: 32,
    contextWindowTokens: 4096,
    tokenCountMethod: tokenCountEvidence.method,
    tokenCountMethodRevision: tokenCountEvidence.methodRevision,
    tokenizerRevision: tokenCountEvidence.tokenizerRevision,
    tokenCountEvidenceDigest: tokenCountEvidence.digest,
    outputSchemaDigest: null,
    outputSchemaValidatorRevision: null,
    allowedOutputBytes: 16_384,
    allowedOutputTokens: 32,
    deadlineUtc: later(30_000),
    createdAtUtc: now,
  });
  assert.ok(proof);
  const permit = {
    schemaVersion: 1,
    permitId: ids.permitId,
    attemptId: ids.attemptId,
    workspaceId: ids.workspaceId,
    runId: ids.runId,
    laneId: ids.laneId,
    nodeId,
    bindingGeneration: 1,
    attemptOrdinal: 1,
    workerId: ids.workerId,
    leaseFence: "1",
    requestProofDigest: proof.digest,
    routeBindingDigest: routeBinding.digest,
    state: "issued" as const,
    issuedAtUtc: now,
    expiresAtUtc: later(1_500),
  };
  const authorization = {
    workerId: ids.workerId,
    claimFence: "1",
    checkedAtUtc: now,
    runActive: true,
    laneActive: true,
    cancellationRequested: false,
    leaseCurrent: true,
    attemptCurrent: true,
    allocationHeld: true,
    policyAllows: true,
    dataPolicyDigest,
    dataClassificationDigest,
    requiredDataClasses: ["workspace_private"],
    allowedDataClasses: ["workspace_private"],
    routeCurrent: true,
    endpointAllowed: true,
    adapterRevision,
    providerId: ids.providerId,
    modelIdentityId: ids.modelIdentityId,
    endpointConfigDigest: registryConfig.configDigest,
    deploymentRevisionId: ids.deploymentRevisionId,
    operation: MODEL_GENERATE_OPERATION_V1,
    credentialSourceKind: "byok_entitlement" as const,
    grantCurrent: true,
    credentialEpoch: "1",
  };
  return {
    ids, now, later, nodeId, requestedModelId, apiSurface, registryConfig, payload: payloadResult.bytes,
    tokenCountEvidence, proof, permit, routeBinding, authorization,
  };
}

test("Groq JSON executor dispatches only after permit consumption and stages the genuine parsed output", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  const observations: unknown[] = [];
  let stagedOutput: string | undefined;
  let finalOutcome: unknown;
  let responseModel = f.requestedModelId;
  globalThis.fetch = async (url, init) => {
    calls.push("provider_fetch");
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    assert.equal((init?.headers as Record<string, string>).Accept, "application/json");
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer test-scoped-token");
    assert.deepEqual(new Uint8Array(init?.body as Uint8Array), f.payload);
    return Response.json({
      id: "chatcmpl_test_01",
      object: "chat.completion",
      model: responseModel,
      choices: [{ index: 0, message: { role: "assistant", content: "Hello from the qualified Groq adapter." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
    });
  };
  const ports = {
    consumePermit: async () => { calls.push("consume_permit"); return { outcome: "consumed" as const, consumedAtUtc: f.now }; },
    resolveCredential: async ({ request }: { request: { authorizationRef: string } }) => {
      calls.push("resolve_credential");
      return {
        bearerToken: "test-scoped-token",
        metadata: {
          schemaVersion: 1,
          leaseId: f.ids.credentialLeaseId,
          permitId: f.ids.permitId,
          authorizationRef: request.authorizationRef,
          credentialSourceKind: "byok_entitlement",
          operation: MODEL_GENERATE_OPERATION_V1,
          providerId: f.ids.providerId,
          credentialEpoch: "1",
          routeBindingDigest: f.routeBinding.digest,
          acquiredAtUtc: f.now,
          expiresAtUtc: f.later(10_000),
        },
        release: async () => { calls.push("release_credential"); },
      };
    },
    appendObservation: async (observation: { frame: { kind: string; text?: string } }) => { observations.push(observation); },
    stageCandidate: async (input: { objectRef: string; sha256: string; byteLength: number; bytes: Uint8Array }) => {
      stagedOutput = new TextDecoder().decode(input.bytes);
      return { objectRef: input.objectRef, sha256: input.sha256, byteLength: input.byteLength };
    },
    validateOutputSchema: async () => { throw new Error("UNEXPECTED_SCHEMA_VALIDATION"); },
    finishAttempt: async (input: unknown) => { finalOutcome = input; },
  };
  try {
    const result = await executeGroqChatCompletionsOnceV1({
      permit: f.permit,
      requestProof: f.proof,
      tokenCountEvidence: f.tokenCountEvidence,
      routeBinding: f.routeBinding,
      authorization: f.authorization,
      registryConfig: f.registryConfig,
      requestPayload: f.payload,
      streamLimits: {
        maxConnectionMs: 1_000, maxTimeToFirstFrameMs: 1_000, maxIdleGapMs: 1_000,
        maxFrameBytes: 4_096, maxResponseBytes: 16_384, maxFrames: 32, maxUsageObservations: 8,
      },
      ports,
    });
    assert.equal(result.status, "finished", JSON.stringify(result));
    assert.deepEqual(calls.slice(0, 3), ["consume_permit", "resolve_credential", "provider_fetch"]);
    assert.equal(calls.at(-1), "release_credential");
    assert.equal(stagedOutput, "Hello from the qualified Groq adapter.");
    assert.equal(observations.some((item) => (item as { frame?: { kind?: string } }).frame?.kind === "usage"), true);
    assert.ok(finalOutcome && typeof finalOutcome === "object");
    const final = finalOutcome as { status: { attemptId: string; dispatch: string; content: string }; outcome: string; candidate: unknown; identityDrift: boolean };
    assert.equal(final.status.attemptId, f.ids.attemptId);
    assert.equal(final.status.dispatch, "finished");
    assert.equal(final.status.content, "candidate_ready");
    assert.equal(final.outcome, "finished");
    assert.ok(final.candidate);
    assert.equal(final.identityDrift, false);

    responseModel = `${f.requestedModelId}-unexpected`;
    stagedOutput = undefined;
    finalOutcome = undefined;
    const drifted = await executeGroqChatCompletionsOnceV1({
      permit: f.permit,
      requestProof: f.proof,
      tokenCountEvidence: f.tokenCountEvidence,
      routeBinding: f.routeBinding,
      authorization: f.authorization,
      registryConfig: f.registryConfig,
      requestPayload: f.payload,
      streamLimits: {
        maxConnectionMs: 1_000, maxTimeToFirstFrameMs: 1_000, maxIdleGapMs: 1_000,
        maxFrameBytes: 4_096, maxResponseBytes: 16_384, maxFrames: 32, maxUsageObservations: 8,
      },
      ports,
    });
    assert.equal(drifted.status, "output_withheld");
    assert.equal(drifted.reasonCode, "PROVIDER_MODEL_IDENTITY_DRIFT");
    assert.equal(stagedOutput, undefined);
    assert.ok(finalOutcome && typeof finalOutcome === "object");
    const driftFinal = finalOutcome as { status: { dispatch: string; content: string }; outcome: string; candidate: unknown; reasonCode: string; identityDrift: boolean };
    assert.equal(driftFinal.status.dispatch, "finished");
    assert.equal(driftFinal.status.content, "withheld");
    assert.equal(driftFinal.outcome, "finished");
    assert.equal(driftFinal.candidate, null);
    assert.equal(driftFinal.reasonCode, "PROVIDER_MODEL_IDENTITY_DRIFT");
    assert.equal(driftFinal.identityDrift, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cancellation before provider dispatch is known-not-sent; cancellation after dispatch stays ambiguous", async () => {
  const originalFetch = globalThis.fetch;

  for (const cancelAfterDispatch of [false, true]) {
    const f = fixture();
    const cancellation = new AbortController();
    const calls: string[] = [];
    let finalOutcome: unknown;
    let staged = false;
    globalThis.fetch = async (_url, init) => {
      calls.push("provider_fetch");
      if (!cancelAfterDispatch) throw new Error("FETCH_MUST_NOT_RUN");
      const signal = init?.signal as AbortSignal;
      queueMicrotask(() => cancellation.abort(new Error("LANE_CANCELLED")));
      return await new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(new Error("network request interrupted"));
        else signal.addEventListener("abort", () => reject(new Error("network request interrupted")), { once: true });
      });
    };
    const ports = {
      consumePermit: async () => ({ outcome: "consumed" as const, consumedAtUtc: f.now }),
      resolveCredential: async ({ request }: { request: { authorizationRef: string } }) => {
        calls.push("resolve_credential");
        if (!cancelAfterDispatch) cancellation.abort(new Error("LANE_CANCELLED"));
        return {
          bearerToken: "test-scoped-token",
          metadata: {
            schemaVersion: 1 as const, leaseId: f.ids.credentialLeaseId, permitId: f.ids.permitId,
            authorizationRef: request.authorizationRef, credentialSourceKind: "byok_entitlement" as const,
            operation: MODEL_GENERATE_OPERATION_V1, providerId: f.ids.providerId, credentialEpoch: "1",
            routeBindingDigest: f.routeBinding.digest, acquiredAtUtc: f.now, expiresAtUtc: f.later(10_000),
          },
          release: async () => { calls.push("release_credential"); },
        };
      },
      appendObservation: async () => { calls.push("append_observation"); },
      stageCandidate: async () => { staged = true; throw new Error("UNEXPECTED_CANDIDATE_STAGE"); },
      validateOutputSchema: async () => { throw new Error("UNEXPECTED_SCHEMA_VALIDATION"); },
      finishAttempt: async (input: unknown) => { finalOutcome = input; },
    };

    try {
      const result = await executeGroqChatCompletionsOnceV1({
        permit: f.permit, requestProof: f.proof, tokenCountEvidence: f.tokenCountEvidence,
        routeBinding: f.routeBinding, authorization: f.authorization, registryConfig: f.registryConfig,
        requestPayload: f.payload,
        streamLimits: {
          maxConnectionMs: 1_000, maxTimeToFirstFrameMs: 1_000, maxIdleGapMs: 1_000,
          maxFrameBytes: 4_096, maxResponseBytes: 16_384, maxFrames: 32, maxUsageObservations: 8,
        },
        signal: cancellation.signal,
        ports,
      });

      assert.equal(staged, false);
      assert.equal(calls.at(-1), "release_credential");
      assert.ok(finalOutcome && typeof finalOutcome === "object");
      const final = finalOutcome as {
        outcome: string;
        candidate: unknown;
        reasonCode: string;
        status: { dispatch: string; content: string };
      };
      assert.equal(final.candidate, null);
      if (cancelAfterDispatch) {
        assert.equal(calls.includes("provider_fetch"), true);
        assert.equal(result.status, "unknown");
        assert.equal(result.reasonCode, "PROVIDER_TRANSPORT_AMBIGUOUS");
        assert.equal(final.outcome, "unknown");
        assert.equal(final.status.dispatch, "unknown");
      } else {
        assert.equal(calls.includes("provider_fetch"), false);
        assert.equal(result.status, "known_not_sent");
        assert.equal(result.reasonCode, "EXECUTION_CANCELLED_BEFORE_SEND");
        assert.equal(final.outcome, "known_not_sent");
        assert.equal(final.status.dispatch, "known_not_sent");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("Cohere output without an observed model identity is withheld before candidate staging", async () => {
  const f = fixture("cohere_chat_v2_sse_v1");
  const originalFetch = globalThis.fetch;
  let staged = false;
  let finalOutcome: unknown;
  const frame = (event: string, body: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify({ type: event, ...body })}\n\n`;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.cohere.com/v2/chat");
    assert.equal((init?.headers as Record<string, string>).Accept, "text/event-stream");
    const body = [
      frame("message-start", { id: "msg_test_1", delta: { message: { role: "assistant" } } }),
      frame("content-start", { index: 0, delta: { message: { content: { type: "text", text: "" } } } }),
      frame("content-delta", { index: 0, delta: { message: { content: { text: "Unidentified model output." } } } }),
      frame("content-end", { index: 0 }),
      frame("message-end", { delta: { finish_reason: "COMPLETE", usage: {
        tokens: { input_tokens: 12, output_tokens: 7 }, billed_units: { input_tokens: 12, output_tokens: 7 },
      } } }),
    ].join("");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  const ports = {
    consumePermit: async () => ({ outcome: "consumed" as const, consumedAtUtc: f.now }),
    resolveCredential: async ({ request }: { request: { authorizationRef: string } }) => ({
      bearerToken: "test-scoped-token",
      metadata: {
        schemaVersion: 1 as const, leaseId: f.ids.credentialLeaseId, permitId: f.ids.permitId,
        authorizationRef: request.authorizationRef, credentialSourceKind: "byok_entitlement" as const,
        operation: MODEL_GENERATE_OPERATION_V1, providerId: f.ids.providerId, credentialEpoch: "1",
        routeBindingDigest: f.routeBinding.digest, acquiredAtUtc: f.now, expiresAtUtc: f.later(10_000),
      },
      release: async () => {},
    }),
    appendObservation: async () => {},
    stageCandidate: async () => { staged = true; throw new Error("UNEXPECTED_CANDIDATE_STAGE"); },
    validateOutputSchema: async () => { throw new Error("UNEXPECTED_SCHEMA_VALIDATION"); },
    finishAttempt: async (input: unknown) => { finalOutcome = input; },
  };
  try {
    const result = await executeCohereChatV2OnceV1({
      permit: f.permit, requestProof: f.proof, tokenCountEvidence: f.tokenCountEvidence,
      routeBinding: f.routeBinding, authorization: f.authorization, registryConfig: f.registryConfig,
      requestPayload: f.payload,
      streamLimits: {
        maxConnectionMs: 1_000, maxTimeToFirstFrameMs: 1_000, maxIdleGapMs: 1_000,
        maxFrameBytes: 4_096, maxResponseBytes: 16_384, maxFrames: 32, maxUsageObservations: 8,
      },
      ports,
    });
    assert.equal(result.status, "output_withheld");
    assert.equal(result.reasonCode, "PROVIDER_MODEL_IDENTITY_UNCONFIRMED");
    assert.equal(staged, false);
    assert.ok(finalOutcome && typeof finalOutcome === "object");
    const final = finalOutcome as {
      status: { dispatch: string; content: string }; outcome: string; candidate: unknown;
      reasonCode: string; identityDrift: boolean | null;
    };
    assert.equal(final.status.dispatch, "finished");
    assert.equal(final.status.content, "withheld");
    assert.equal(final.outcome, "finished");
    assert.equal(final.candidate, null);
    assert.equal(final.reasonCode, "PROVIDER_MODEL_IDENTITY_UNCONFIRMED");
    assert.equal(final.identityDrift, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
