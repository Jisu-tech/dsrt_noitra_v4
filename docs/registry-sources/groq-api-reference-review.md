# Groq API-reference source review — Chat Completions

**Scope:** One anonymous HTTPS capture of Groq's official `/docs/api-reference` page. The scheduled scan is bounded to one page and a 5 MiB response. Redirects are rejected. No API key, prompt, or account data is sent.

**Purpose:** Extract only the documented Chat Completions method/path, required `model` and `messages` fields, non-streaming default, returned model identity, and token-usage receipt fields. The parser binds every claim to the exact captured page digest and scan observation.

**Authority:** Captured values are `candidate_only_no_route_authority`. They do not approve an endpoint, model capability, price, tariff, policy, credential entitlement, route, or provider send. This scan exists to support exact-model route preparation; it cannot release execution.

**Source:** <https://console.groq.com/docs/api-reference>.

The reviewed one-page manifest is [groq-api-reference-manifest.json](./groq-api-reference-manifest.json). Exact response bytes are held outside the repository under the configured Codex cache. The worker's scheduled capture will create a new digest-bound observation and candidate for each scan; this note does not make claims about future page versions.
