import assert from "node:assert/strict";
import test from "node:test";
import {
  executeCohereChatV2OnceV1,
  executeFireworksChatCompletionsOnceV1,
  executeAnthropicMessagesOnceV1,
  executeMistralChatCompletionsOnceV1,
  executeGroqChatCompletionsOnceV1,
  executeOpenAiChatCompletionsOnceV1,
  executeOpenRouterChatCompletionsOnceV1,
  executeXaiResponsesOnceV1,
} from "../dist/openai-chat-completions-http.js";

const streamLimits = {
  maxConnectionMs: 1_000,
  maxTimeToFirstFrameMs: 1_000,
  maxIdleGapMs: 1_000,
  maxFrameBytes: 4_096,
  maxResponseBytes: 16_384,
  maxFrames: 32,
  maxUsageObservations: 8,
};

const endpoints = [
  {
    apiSurface: "openai_chat_completions_sse_v1",
    execute: executeOpenAiChatCompletionsOnceV1,
  },
  {
    apiSurface: "anthropic_messages_sse_v1",
    execute: executeAnthropicMessagesOnceV1,
  },
  {
    apiSurface: "fireworks_chat_completions_sse_v1",
    execute: executeFireworksChatCompletionsOnceV1,
  },
  { apiSurface: "xai_responses_sse_v1", execute: executeXaiResponsesOnceV1 },
  { apiSurface: "cohere_chat_v2_sse_v1", execute: executeCohereChatV2OnceV1 },
  {
    apiSurface: "mistral_chat_completions_sse_v1",
    execute: executeMistralChatCompletionsOnceV1,
  },
  {
    apiSurface: "openrouter_chat_completions_sse_v1",
    execute: executeOpenRouterChatCompletionsOnceV1,
  },
  {
    apiSurface: "groq_chat_completions_json_v1",
    execute: executeGroqChatCompletionsOnceV1,
  },
];

test("no provider adapter can access credentials or the network without a valid send permit", async (t) => {
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  let credentialCalls = 0;
  let permitCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("UNEXPECTED_NETWORK_CALL");
  };
  const ports = {
    consumePermit: async () => {
      permitCalls += 1;
      return { outcome: "denied" };
    },
    resolveCredential: async () => {
      credentialCalls += 1;
      throw new Error("UNEXPECTED_CREDENTIAL_ACCESS");
    },
    appendObservation: async () => {},
    stageCandidate: async () => {
      throw new Error("UNEXPECTED_ARTIFACT_STAGE");
    },
    validateOutputSchema: async () => {
      throw new Error("UNEXPECTED_SCHEMA_VALIDATION");
    },
    finishAttempt: async () => {},
  };

  try {
    for (const endpoint of endpoints) {
      await t.test(endpoint.apiSurface, async () => {
        const result = await endpoint.execute({
          permit: null,
          requestProof: null,
          tokenCountEvidence: null,
          routeBinding: null,
          authorization: null,
          registryConfig: null,
          requestPayload: new Uint8Array(),
          streamLimits,
          ports,
        });
        assert.deepEqual(result, {
          status: "authorization_denied",
          reason: "PERMIT_INVALID",
        });
        assert.equal(permitCalls, 0);
        assert.equal(credentialCalls, 0);
        assert.equal(networkCalls, 0);
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
