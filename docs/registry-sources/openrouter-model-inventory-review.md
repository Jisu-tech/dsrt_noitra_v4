# OpenRouter model inventory source review

**Decision:** Approved for credential-free catalog inventory only under the product owner's standing build authorization recorded in this Codex thread on 27 November 2026.

## Source and evidence

- Official API reference: [List all models and their properties](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties).
- Exact request: `GET https://openrouter.ai/api/v1/models`, with `Accept: application/json`, no query parameters, no cookies, no Authorization header, and redirects rejected.
- The official reference documents a complete list when `offset` and `limit` are omitted. Its generated examples show bearer authentication and a `401 Missing Authentication header` response. The build environment independently made a direct unauthenticated GET and observed HTTP 200 with `application/json`, 926,801 decoded bytes, valid JSON, and 477 model entries. No credential or user prompt was sent. This observed public access is treated as an operational fact, not a guarantee; any future non-200 response, redirect, schema mismatch, or byte-limit violation fails the scan without credential fallback.
- The inventory parser consumes only each entry's exact `id` and optional `name`. The returned model list and the endpoint's other metadata are not saved in this review file.

## Scope and limits

- Source key: `openrouter.public-models`; parser revision: `openrouter.models.v1`.
- Coverage is the single provider-wide model identity inventory at `/api/v1/models`; no account filtering or API-key discovery is part of this source.
- Capture budget: one page, 15-second request timeout, and at most 5 MiB decoded JSON. The worker also enforces its 20 MiB whole-job cap.
- Parsed rows are `candidate_only`. This review does not approve route surfaces, capabilities, context/output limits, prices, endpoint availability, tariffs, model deployments, credentials, or user-prompt egress.
- The scanner's anonymous fetch is read-only and may fail closed if OpenRouter changes the endpoint's access behavior.

## Approval record

The Supabase onboarding RPC records the active workspace owner as reviewer, the reason `OFFICIAL_SOURCE_PUBLIC_CATALOG`, and the SHA-256 digest of this retained review file. The registration transaction also queues one bounded scan job. The scan is not run by this approval step.
