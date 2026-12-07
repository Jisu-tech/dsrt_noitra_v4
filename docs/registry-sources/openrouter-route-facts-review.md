# OpenRouter route fact candidate source review

**Decision:** Approve one credential-free, read-only catalog capture for bounded route-fact candidates. This source does not approve any model route or provider send.

## Official source and captured fields

- Official API reference: [List all models and their properties](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties).
- Fixed request: `GET https://openrouter.ai/api/v1/models`, `Accept: application/json`, no query, cookies, Authorization header, redirects rejected, 15-second timeout, one page, at most 5 MiB decoded JSON.
- The official schema example documents `id`, `name`, `context_length`, `architecture.input_modalities`, `architecture.output_modalities`, `architecture.tokenizer`, `pricing`, `supported_parameters`, `endpoints`, and `top_provider.context_length`, `top_provider.max_completion_tokens`, and `top_provider.is_moderated`.
- The versioned parser retains only those bounded fields. Pricing is preserved as bounded raw JSON because the live API includes nested objects and arrays; it is not converted into a tariff, unit, or cost estimate. Missing fields remain `null`. New response properties are ignored; malformed or over-limit captured facts fail the scan.
- The registration command independently checks current anonymous access and the captured shape before it queues the scan. If the endpoint requires authentication, redirects, exceeds limits, or changes schema, registration/scan fails closed. Provider credentials and user prompts are never sent to this source.

## Authority boundaries

- Source key: `openrouter.public-route-facts`; parser revision: `openrouter.route-facts.v1`.
- Candidate rows are bound to the exact approved manifest, provider, source scope, completed scan fence, response digest, and observation.
- These facts are source claims only. They do not prove a deployment, endpoint configuration, account-specific availability, tokenizer compatibility, feature support, price applicability, pricing unit, billing rules, terms, region, policy, entitlement, executable route, or permission to send task content.
- Raw price values must be reconciled against current official commercial terms and explicit charge rules before a tariff can be authored. Endpoint path presence is not evidence that a specific model is accepted by that endpoint in the user's account.
- The scan persists these rows in a separate append-only candidate table. The only read grant is the registry operator after the scan completes. No route publication or dispatch code reads this table as authority.

