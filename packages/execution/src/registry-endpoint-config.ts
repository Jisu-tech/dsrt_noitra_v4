import { digestJson } from "@noitra/admission";
import {
  ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1,
  AnthropicMessagesEndpointConfigV1,
  FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  FireworksChatCompletionsEndpointConfigV1,
  OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OpenAiChatCompletionsEndpointConfigV1,
  XAI_RESPONSES_ADAPTER_REVISION_V1,
  XaiResponsesEndpointConfigV1,
  COHERE_CHAT_V2_ADAPTER_REVISION_V1,
  CohereChatV2EndpointConfigV1,
  MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  MistralChatCompletionsEndpointConfigV1,
  OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OpenRouterChatCompletionsEndpointConfigV1,
  GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1,
  GroqChatCompletionsJsonEndpointConfigV1,
  RegistryEndpointConfigBodyV1,
  RegistryEndpointConfigV1,
} from "@noitra/contracts/v1";
import type { ProviderEndpointConfig } from "@noitra/contracts/v1";
import { z } from "zod";

export const ANTHROPIC_MESSAGES_API_VERSION_V1 = "2023-06-01" as const;

const Digest = z.string().regex(/^[0-9a-f]{64}$/);

export type VerifiedProviderEndpointConfigResultV1 =
  | { ok: false; reason: "REGISTRY_CONFIG_INVALID" | "REGISTRY_CONFIG_DIGEST_MISMATCH" | "ROUTE_CONFIG_PIN_MISMATCH" | "UNSUPPORTED_API_SURFACE" | "API_PATH_NOT_ALLOWED" }
  | { ok: true; endpointConfig: ProviderEndpointConfig; endpointConfigDigest: string };

/**
 * Construct the exact executor endpoint object from one approved registry record.
 * configDigest seals the canonical registry record body, not the adapter projection.
 * This keeps route pins bound to all approved endpoint metadata while allowing
 * the adapter projection to remain a strict, versioned subset of that record.
 */
export function buildVerifiedProviderEndpointConfigV1(input: {
  registryConfig: unknown;
  expectedProviderId: string;
  expectedConfigKey: string;
  expectedConfigDigest: string;
}): VerifiedProviderEndpointConfigResultV1 {
  const registry = RegistryEndpointConfigV1.safeParse(input.registryConfig);
  if (!registry.success || registry.data.approvalState !== "approved"
    || !z.uuid().safeParse(input.expectedProviderId).success
    || !/^[a-z0-9][a-z0-9._:-]{0,127}$/u.test(input.expectedConfigKey)
    || !Digest.safeParse(input.expectedConfigDigest).success) {
    return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
  }
  const source = registry.data;
  const { configDigest, ...registryBody } = source;
  const registryBodyParsed = RegistryEndpointConfigBodyV1.safeParse(registryBody);
  if (!registryBodyParsed.success || digestJson(registryBodyParsed.data) !== configDigest) {
    return { ok: false, reason: "REGISTRY_CONFIG_DIGEST_MISMATCH" };
  }
  if (source.providerId !== input.expectedProviderId || source.configKey !== input.expectedConfigKey
    || source.configDigest !== input.expectedConfigDigest) {
    return { ok: false, reason: "ROUTE_CONFIG_PIN_MISMATCH" };
  }

  let endpointConfig: ProviderEndpointConfig;
  let expectedPath: string;
  if (source.surfaceId === "openai_chat_completions_sse_v1") {
    expectedPath = source.endpointPath ?? "/v1/chat/completions";
    const parsed = OpenAiChatCompletionsEndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else if (source.surfaceId === "fireworks_chat_completions_sse_v1") {
    expectedPath = source.endpointPath ?? "/inference/v1/chat/completions";
    const parsed = FireworksChatCompletionsEndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else if (source.surfaceId === "anthropic_messages_sse_v1") {
    expectedPath = source.endpointPath ?? "/v1/messages";
    const parsed = AnthropicMessagesEndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
      apiVersion: ANTHROPIC_MESSAGES_API_VERSION_V1,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else if (source.surfaceId === "xai_responses_sse_v1") {
    expectedPath = source.endpointPath ?? "/v1/responses";
    const parsed = XaiResponsesEndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: XAI_RESPONSES_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else if (source.surfaceId === "cohere_chat_v2_sse_v1") {
    expectedPath = source.endpointPath ?? "/v2/chat";
    const parsed = CohereChatV2EndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: COHERE_CHAT_V2_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else if (source.surfaceId === "mistral_chat_completions_sse_v1") {
    expectedPath = source.endpointPath ?? "/v1/chat/completions";
    const parsed = MistralChatCompletionsEndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else if (source.surfaceId === "openrouter_chat_completions_sse_v1") {
    expectedPath = source.endpointPath ?? "/api/v1/chat/completions";
    const parsed = OpenRouterChatCompletionsEndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else if (source.surfaceId === "groq_chat_completions_json_v1") {
    expectedPath = source.endpointPath ?? "/openai/v1/chat/completions";
    const parsed = GroqChatCompletionsJsonEndpointConfigV1.safeParse({
      schemaVersion: 1,
      adapterRevision: GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1,
      apiSurface: source.surfaceId,
      endpointUrl: `${source.endpointOrigin}${expectedPath}`,
      allowedOrigin: source.endpointOrigin,
    });
    if (!parsed.success) return { ok: false, reason: "REGISTRY_CONFIG_INVALID" };
    endpointConfig = parsed.data;
  } else {
    return { ok: false, reason: "UNSUPPORTED_API_SURFACE" };
  }

  const pathAllowed = source.allowedPathPrefixes.some((prefix) =>
    expectedPath === prefix || expectedPath.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
  if (!pathAllowed) return { ok: false, reason: "API_PATH_NOT_ALLOWED" };
  return { ok: true, endpointConfig, endpointConfigDigest: source.configDigest };
}
