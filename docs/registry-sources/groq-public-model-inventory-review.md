# Groq public model inventory capture

## Scope

- Source: `https://console.groq.com/docs/models`
- Request: one unauthenticated HTTPS `GET`, one page, no redirects, maximum response size 1 MiB.
- Captured fields: model ID and displayed model name from the provider's public model directory.
- Data destination: the existing private registry evidence store in the configured Supabase project.
- Cadence: the registry job ledger supports six-hour UTC slots. Repeated captures remain evidence snapshots; they do not publish a route catalog.

## Authority boundaries

This capture supports model-identity review only. It does not establish account availability, endpoint, capability, tariff, terms, deployment identity, route eligibility, entitlement, or permission to send task content. A model absent from a complete future capture is recorded as absent from that source snapshot; the scan itself does not retire a route or model identity. Route lifecycle changes require the separate source-bound review and release controls.

## Latest capture — 7 Dec 2026

- The owner-approved source manifest was registered in hosted Supabase and one scan completed under its fenced worker lease.
- The exact approved `/docs/models` page returned HTTP 200 and produced 14 ID/name candidates; `openai/gpt-oss-20b` is present.
- The decoded page was 374,389 bytes. The scan recorded source digest `9caf2e5905d6289822c1d8dcee8bd959941a9114daf70011d18315c0ae70eefd` and left the scan in `waiting_evidence` for identity review.
- The initial source registration response digest is `2b12f7bfed3c181b188ede9555b5f96158508f5814e091782b0fa91f1b041d8f`; registration and scanning sent no API key or task prompt.
- No route, endpoint, capability, tariff, policy, entitlement, or model-send authority was created.

The source worker rejects redirects, invalid content types, invalid UTF-8, malformed or empty model tables, digest mismatches, and responses over the declared bound. Captured bytes are retained outside the repository under the external Codex evidence cache. No API key, user prompt, or task content is sent to the public documentation site.
