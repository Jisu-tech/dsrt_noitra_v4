import {
  executeAnthropicMessagesOnceV1,
  executeFireworksChatCompletionsOnceV1,
  executeOpenAiChatCompletionsOnceV1,
  executeXaiResponsesOnceV1,
  executeCohereChatV2OnceV1,
  executeMistralChatCompletionsOnceV1,
  executeOpenRouterChatCompletionsOnceV1,
  executeGroqChatCompletionsOnceV1,
  type AnthropicMessagesHttpPortsV1,
  type AnthropicMessagesHttpResultV1,
  type OpenAiChatCompletionsHttpResultV1,
} from "./openai-chat-completions-http.js";

/** Supported HTTP/SSE surfaces are selected from the authenticated route record. */
export type RegisteredProviderApiSurfaceV1 =
  | "openai_chat_completions_sse_v1"
  | "fireworks_chat_completions_sse_v1"
  | "anthropic_messages_sse_v1"
  | "xai_responses_sse_v1"
  | "cohere_chat_v2_sse_v1"
  | "mistral_chat_completions_sse_v1"
  | "openrouter_chat_completions_sse_v1"
  | "groq_chat_completions_json_v1";

export type RegisteredProviderHttpResultV1 =
  | OpenAiChatCompletionsHttpResultV1
  | AnthropicMessagesHttpResultV1;

/**
 * Shared dual-provider entry point. The caller supplies the API surface resolved
 * from the verified registry/deployment record; this function never guesses a
 * provider or silently falls back to a different protocol. The executor still
 * verifies the exact endpoint digest, route binding, request proof, permit,
 * credential lease, and provider body before dispatch.
 */
export async function executeRegisteredProviderOnceV1(input: {
  apiSurface: RegisteredProviderApiSurfaceV1;
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: AnthropicMessagesHttpPortsV1;
}): Promise<RegisteredProviderHttpResultV1> {
  if (input.apiSurface === "openai_chat_completions_sse_v1") {
    return executeOpenAiChatCompletionsOnceV1(input);
  }
  if (input.apiSurface === "fireworks_chat_completions_sse_v1") {
    return executeFireworksChatCompletionsOnceV1(input);
  }
  if (input.apiSurface === "anthropic_messages_sse_v1") {
    return executeAnthropicMessagesOnceV1(input);
  }
  if (input.apiSurface === "xai_responses_sse_v1") {
    return executeXaiResponsesOnceV1(input);
  }
  if (input.apiSurface === "cohere_chat_v2_sse_v1") {
    return executeCohereChatV2OnceV1(input);
  }
  if (input.apiSurface === "mistral_chat_completions_sse_v1") {
    return executeMistralChatCompletionsOnceV1(input);
  }
  if (input.apiSurface === "openrouter_chat_completions_sse_v1") {
    return executeOpenRouterChatCompletionsOnceV1(input);
  }
  if (input.apiSurface === "groq_chat_completions_json_v1") {
    return executeGroqChatCompletionsOnceV1(input);
  }
  // Protect JavaScript callers and data crossing an untyped boundary.
  return { status: "authorization_denied", reason: "PROVIDER_API_SURFACE_UNSUPPORTED" };
}

