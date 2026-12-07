# Groq model facts source review — `openai/gpt-oss-20b`

**Decision:** Approved for one bounded, credential-free public documentation capture under the product owner's standing build authorization in this thread on 6 December 2026. This does not approve any model route, tariff, policy, entitlement, or execution.

## Live capture evidence

- Retrieved from the existing Noitra service container over unauthenticated HTTPS on 6 December 2026: HTTP 200, `text/html`, 351,744 bytes, with no redirect and no credential or prompt.
- SHA-256 of the exact response bytes: `a960b6b40ba709256666ba2bd26b66c2feab87f47a8ed954b2766249ffa8fe1e`.
- The current `groq.public-model-facts.html.v1` parser accepted those exact bytes for the exact path and extracted model ID `openai/gpt-oss-20b`, display name `GPT OSS 20B`, input `$0.17`, cached input `$0.09`, output `$0.36` per million tokens, context window `131072`, and maximum output `65536`.
- The response bytes are retained outside the repository at `C:\Users\jisum\Documents\Codex\_noitra-codex-cache\groq-public-evidence\gpt-oss-20b.html`. The initial parser check used an in-memory manifest solely to exercise the parser; it did not create a hosted observation or candidate. The extraction remains a source candidate, not a tariff or route fact.

## Source and scope

- Official model documentation: <https://console.groq.com/docs/model/openai/gpt-oss-20b>.
- **7 Dec recheck:** The current [model detail page](https://console.groq.com/docs/model/openai/gpt-oss-20b) and [supported models table](https://console.groq.com/docs/models) both show $0.17 input / $0.36 output per million tokens, 131,072 context, and 65,536 maximum output for this model. Groq's [API reference](https://console.groq.com/docs/api-reference) identifies `POST https://api.groq.com/openai/v1/chat/completions` and documents `max_completion_tokens`; its [text generation guide](https://console.groq.com/docs/text-chat) describes the messages interface. These public statements match the latest captured model facts, but remain source claims until an authorized route, account-specific billing treatment, and runtime qualification are established.
- Official supported-model inventory: <https://console.groq.com/docs/models>.
- Official account-scoped model-list endpoint documented by Groq: `GET https://api.groq.com/openai/v1/models`. The page documents bearer authentication for that endpoint. Account model discovery used the product BYOK verification flow; registry capture used only anonymous public documentation access.
- Proposed manifest scope: source key `groq.public-model-facts`, parser revision `groq.public-model-facts.html.v1`, provider `groq`, host `console.groq.com`, exactly `/docs/model/openai/gpt-oss-20b`, one page, no credential, redirects rejected, bounded response body.
- The registry parser implementation and bounded HTML fixture test exist in `packages/registry/src/source-model-inventory.ts` and `packages/registry/test/groq-model-facts.test.ts`. The live capture above demonstrates that this response matched the parser on this date; it does not qualify future page versions.
- The bounded scan pipeline, append-only scan-fenced candidate storage, and operator-only query are implemented. The hosted review query returned candidate `9f5a50de-3706-4402-bf73-8e0400fce042`, digest `7c36482a3183121f824eb76b49ead9f922654569c18cba273acfb2ba44992046`, for the exact model and source page. It remains `candidate_only_no_route_authority`; it is not a tariff, approved route, entitlement, or send permit.

## Facts the parser may retain

The parser is intended to retain only the exact model ID/name, documented input and output USD per-million-token prices (and cached-input price when present), context-window tokens, maximum output tokens, and a content digest/evidence URI/time. Missing or unrecognized required fields fail the parse; it must not guess values or scrape unrelated documentation.

## Authority boundaries and acceptance

- These are public documentation claims, not independently validated prices, billing terms, account availability, API acceptance, rate limits, capabilities, endpoint authorization, a tariff, a route, or permission to send prompts.
- The captured tariff-like numbers must be checked against current official commercial terms and explicit charge rules before a tariff can be activated. Token limits and model identity must be checked against the exact account and execution surface.
- Registration queues only a bounded source scan; it grants no route or dispatch authority.
- Source-capture acceptance is met for the recorded scan: anonymous, redirect-free fetch, parser success for the exact model, digest-bound evidence, and hosted candidate review. Each later scan still requires its own evidence. Any page drift, extra path, missing fact, or parser ambiguity fails closed.
- Source reviewed from official Groq documentation on 6 December 2026. A future capture must store its own observation time and response digest; this note does not freeze mutable documentation.
