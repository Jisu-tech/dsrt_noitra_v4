# BYOK account model discovery

Credential setup checks a user-supplied key against a provider's fixed HTTPS authentication or model-list endpoint and captures a bounded, account-scoped model snapshot. OpenRouter is checked against its authenticated current-key endpoint before its public model list is read. Setup does not send prompts or perform inference. Redirects are rejected, response bodies and request duration are bounded, and provider response bodies and credentials are excluded from application errors and logs.

## Supported account catalogs

| Provider | Fixed endpoint | Snapshot interpretation |
| --- | --- | --- |
| OpenAI | `GET https://api.openai.com/v1/models` | Account model IDs; lifecycle is unknown because this endpoint does not establish route capability or deployment health. |
| Together AI | `GET https://api.together.ai/v1/models` | Authenticated OpenAI-compatible model list for this Together account; IDs are preserved exactly and lifecycle is unknown. This does not imply that every returned model supports the same chat surface. |
| Anthropic | `GET https://api.anthropic.com/v1/models` | Account model IDs and display names with bounded pagination; lifecycle is retained when returned. |
| xAI | `GET https://api.x.ai/v1/language-models` | Account language model IDs; lifecycle is unknown. |
| Cohere | `GET https://api.cohere.com/v1/models?endpoint=chat` | Account-visible chat model names with bounded pagination and deprecation metadata. |
| Groq | `GET https://api.groq.com/openai/v1/models` | Account-visible model IDs and active flag when returned. |
| Mistral | `GET https://api.mistral.ai/v1/models` | Account-visible model IDs, display names, and deprecation metadata when returned. |
| DeepSeek | `GET https://api.deepseek.com/models` | Account model IDs; lifecycle is unknown. |
| Google Gemini | `GET https://generativelanguage.googleapis.com/v1beta/models` | Account-visible models advertising `generateContent`; the key is sent in `x-goog-api-key`, never in the URL. This does not establish compatibility with Google's recommended Interactions API or qualify a route; see [provider adapter qualification](architecture/provider-adapter-qualification.md). |
| Cerebras | `GET https://api.cerebras.ai/v1/models` | Account-visible model IDs; lifecycle is unknown. |
| Fireworks AI | Bounded account and model-list requests under `https://api.fireworks.ai/v1/` | Only models returned for accessible accounts and marked serverless-capable are included; provider resource name is the model ID. |
| OpenRouter | `GET https://openrouter.ai/api/v1/key`, then `GET https://openrouter.ai/api/v1/models` | First verify the submitted bearer key through the authenticated current-key endpoint; reject management and provisioning keys that are not inference credentials. The public model list then records aggregator model IDs and names; it does not identify or authorize an upstream provider route. |

Catalog snapshots are bounded to 2,000 model records in credential settings. Provider account model lists are discovery evidence only. A listed model does not prove that a specific API surface is accepted, establish capabilities or context limits, provide a verified tariff, satisfy data-class policy, or qualify the model for a task. Only separately approved immutable route records can authorize task routing.

## Inference adapter boundary

The worker has seven code-level text streaming surfaces: OpenAI Chat Completions, Anthropic Messages, Fireworks Chat Completions, xAI Responses, Cohere Chat v2, Mistral Chat Completions, and OpenRouter Chat Completions. That support does not mean every account-listed model is compatible or qualified. The other catalog providers have no inference adapter in this checkout. OpenRouter is treated as its own aggregator route; it cannot inherit upstream route approval, and an exact upstream provider pin plus observable selected-route evidence are still required before release. Cohere's documented streaming response does not report the model ID, which blocks routes that require observed model identity. Adapter details and remaining evidence requirements are tracked in [provider adapter qualification](architecture/provider-adapter-qualification.md).

Live model dispatch remains disabled by the global release gate. Before task content can be sent, the exact provider/model route still needs current deployment identity, endpoint, capability, context-fit, tariff, policy, credential entitlement, data-class authorization, one-use send permits, settlement, and evaluation/publication evidence. See [ADR-0006](decisions/ADR-0006-execution-profiles-and-truthful-progress.md) and [ADR-0007](decisions/ADR-0007-work-mode-byok-route.md).

## Provider references

- [OpenAI list models](https://platform.openai.com/docs/api-reference/models/list)
- [Together AI OpenAI compatibility and model-list endpoint](https://docs.together.ai/docs/inference/openai-compatibility)
- [Anthropic models list](https://docs.anthropic.com/en/api/models-list)
- [xAI models endpoint](https://docs.x.ai/developers/rest-api-reference/inference/models)
- [Cohere list models](https://docs.cohere.com/reference/list-models)
- [Groq models list](https://console.groq.com/docs/api-reference#models-list-models)
- [Mistral models endpoint](https://docs.mistral.ai/api/endpoint/models)
- [DeepSeek list models](https://api-docs.deepseek.com/api/list-models/)
- [Google Gemini models list](https://ai.google.dev/api/models)
- [Cerebras API documentation](https://inference-docs.cerebras.ai/)
- [Fireworks account and model APIs](https://docs.fireworks.ai/api-reference)
- [OpenRouter models API](https://openrouter.ai/docs/api/api-reference/models/get-models)
- [OpenRouter current API key](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key)
