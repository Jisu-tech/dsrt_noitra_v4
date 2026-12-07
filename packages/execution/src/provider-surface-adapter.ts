import {
  ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1,
  COHERE_CHAT_V2_ADAPTER_REVISION_V1,
  FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1,
  XAI_RESPONSES_ADAPTER_REVISION_V1,
} from "@noitra/contracts/v1";
import type { ProviderApiSurfaceV1 } from "./data-classification.js";

const SurfaceAdapterPairsV1 = [
  ["openai_chat_completions_sse_v1", OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1],
  ["fireworks_chat_completions_sse_v1", FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1],
  ["anthropic_messages_sse_v1", ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1],
  ["xai_responses_sse_v1", XAI_RESPONSES_ADAPTER_REVISION_V1],
  ["cohere_chat_v2_sse_v1", COHERE_CHAT_V2_ADAPTER_REVISION_V1],
  ["mistral_chat_completions_sse_v1", MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1],
  ["openrouter_chat_completions_sse_v1", OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1],
  ["groq_chat_completions_json_v1", GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1],
] as const satisfies ReadonlyArray<readonly [ProviderApiSurfaceV1, string]>;

/** Return the pinned adapter revision for a supported provider surface; unknown surfaces fail closed. */
export function providerAdapterRevisionForSurfaceV1(surface: string): string | null {
  return SurfaceAdapterPairsV1.find(([candidate]) => candidate === surface)?.[1] ?? null;
}

/** Return the exact provider surface for a supported pinned adapter revision. */
export function providerSurfaceForAdapterRevisionV1(adapterRevision: string): ProviderApiSurfaceV1 | null {
  return SurfaceAdapterPairsV1.find(([, candidate]) => candidate === adapterRevision)?.[0] ?? null;
}

/** Frozen pairs for exhaustive qualification and inventory tooling. */
export const SUPPORTED_PROVIDER_SURFACE_ADAPTER_PAIRS_V1 = SurfaceAdapterPairsV1;
