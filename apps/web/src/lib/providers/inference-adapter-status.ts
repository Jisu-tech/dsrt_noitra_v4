/**
 * User-facing support disclosure for provider APIs whose inference surface is
 * implemented in the execution package. This describes wire compatibility
 * only; it does not imply that a provider route is configured or approved.
 */
const ADAPTER_LABELS: Readonly<Record<string, string>> = {
  openai: "OpenAI Chat Completions",
  anthropic: "Anthropic Messages",
  fireworks: "Fireworks Chat Completions",
  xai: "xAI Responses",
  cohere: "Cohere Chat v2",
  mistral: "Mistral Chat Completions",
  openrouter: "OpenRouter Chat Completions",
  groq: "Groq Chat Completions (JSON)",
};

export function providerInferenceAdapterStatusV1(providerKey: string): string {
  const adapter = ADAPTER_LABELS[providerKey];
  if (!adapter) {
    return "Key verification and model listing are available. Inference is not implemented for this provider yet.";
  }
  return `${adapter} adapter is implemented. This model still needs an approved endpoint and route, plus release qualification, before Noitra can send a request.`;
}

export function providerInferenceAdapterLabelV1(providerKey: string): string | null {
  return ADAPTER_LABELS[providerKey] ?? null;
}
