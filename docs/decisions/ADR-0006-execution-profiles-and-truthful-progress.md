# ADR-0006: Separate execution profiles and truthful progress

- **Status:** Accepted for implementation; provider dispatch remains disabled pending qualification.
- **Decision date:** 23 Nov 2026
- **Decision owner:** Product owner, in this Codex thread

## Context

The product needs a simple chat surface with a powerful, provider-neutral execution system. The owner requires both OpenAI and Anthropic integrations from the first live integration, prefers Supabase Vault for credentials, rejects provider token-count egress before route selection, and prohibits fabricated output or misleading progress. The U-01 master specification recommends a simulator-first local functional phase followed by controlled provider enablement. N4-15 requires distinct controlled-demonstration and enterprise-production scopes.

The repository has a fixture-only web admission path, an isolated dual-provider one-send adapter path, persisted safe progress projections, and a model execution consumer conditionally invoked by the worker entrypoint. Runtime configuration still rejects enabling that consumer while the release gate is false. These pieces have different readiness levels and must not be presented as one enabled production feature.

## Decision

1. Keep fixture, provider execution, and disabled modes explicit and separate. Fixture runs remain zero-egress plumbing checks. They must state that the submitted task was not processed, must never return a synthetic answer as a real answer, and must remain visibly labeled in the UI and stored result.
2. Keep the OpenAI and Anthropic adapter implementations in the first live execution scope. Route selection chooses one eligible provider per selected route; the product must not infer that both providers were called or promise a comparison unless a separately authorized War study actually runs both arms.
   A provider-neutral OpenAI-compatible endpoint projection is not itself a provider-support claim. Additional providers require exact request/stream/usage conformance, deployment identity and billing evidence, and a separately approved route. The repository now contains code-level Fireworks, xAI Responses, and Cohere Chat v2 adapters in addition to OpenAI and Anthropic; those implementations do not qualify a route. Cohere's stream does not provide a model ID for identity-drift verification, and every provider still requires route-specific evidence and release gates. See `docs/architecture/provider-adapter-qualification.md`.
3. Use Supabase Vault as the selected credential store as recorded in ADR-0002. BYOK and managed-pool credential scopes remain distinct and must pass current authorization, one-use send-permit, settlement, and revocation checks.
4. Count tokens locally before route selection. Estimates are model/API aware, explicitly uncertain, and usable only with supported profile evidence and calibration. Apply conservative context margins; unsupported modalities, missing samples, or context-fit uncertainty fail closed. Provider count endpoints are optional future capabilities and are not required for routing.
5. Display only allowlisted, persisted system progress. The interface may show stages such as request preparation, provider-stream opening, bounded response-byte progress, verification, and publication only when those events are recorded and authorized for the user. Never render private chain-of-thought, invented token streams, or provider internals as “thinking.”
6. Do not release or enable the model execution profile until the queue supports all eligible node kinds, predecessor artifacts, current schema validation, complete candidate evaluation and publication, provider charge settlement/reconciliation, operator-supplied stream limits, and SQL/runtime qualification. The worker entrypoint may contain a conditional consumer call only while the runtime release gate rejects the enabled profile. A passing typecheck or a configured key alone is not an enablement gate.
7. Treat the 40–50% savings range as an unverified research target. Claim savings only for a preregistered, matched population with independent quality evidence, complete reconciled costs, and the applicable release approvals.

## Current implementation evidence

- The workspace screen states that fixture mode performs admission and worker plumbing only and does not call a model. Fixture outputs identify themselves as plumbing results, and the database message says the submitted task was not processed.
- `workerRuntimeConfig` rejects the fixture profile when `NODE_ENV=production`; live provider execution has no enabled production profile.
- OpenAI Chat Completions and Anthropic Messages one-send adapters and the isolated execution consumer exist. `apps/worker/src/main.ts` conditionally invokes the consumer for the enabled profile, but `workerRuntimeConfig` currently rejects `NOITRA_MODEL_EXECUTION_PROFILE=enabled` because the required DAG, settlement, publication, and PostgreSQL/runtime gates are incomplete.
- Plan catalogs admit model `generate`, registered deterministic `assemble`, and a declarative `verify` gate that is compiled into the independent verifier path; `verify` is not dispatched by the model-serving worker. Unimplemented `read_evidence`, `local_transform`, `render`, and `select` nodes remain rejected. The worker source includes atomic verifier bootstrap, and the dedicated verifier source includes lease-fenced candidate loading, registered deterministic gate evaluation, Vault-backed signing, and authorized assessment persistence. A separate lease-fenced publication queue rechecks the settled source, candidate bytes, signed attestations, and release report before publication. These are source implementations, not a database-qualified end-to-end answer path: no eligible real candidate has traversed them, the hosted project has no active recipe or approved route, and no genuine amplification result exists.
- `apps/web/src/lib/http/run-projection.ts` allowlists content-free progress events; `apps/web/src/components/work/work-chat.tsx` displays recorded activity and does not expose private model reasoning.
- ADR-0002 selects Supabase Vault. ADR-0005 records the owner's local-only token-count decision and uncertainty requirements.

These are source/code observations, not runtime qualification, provider evidence, or release approval.

## Required evidence before live enablement

- [ ] Both providers pass adapter conformance and fault/recovery qualification for their supported request surfaces.
- [ ] BYOK and managed-pool secrets use separate current authorization scopes and Supabase Vault resolution; no secret appears in browser state or logs.
- [ ] Local token estimates have sufficient recent provider-usage calibration for every enabled profile. Unsupported tools, structured fields, and modalities remain ineligible until separately modeled and qualified.
- [ ] Stream limits are deployment-supplied, validated, and exercised under timeout, cancellation, oversized-frame, and lease-loss cases.
- [ ] Every model and local DAG node has an authenticated handler; predecessor artifact access is current and digest-bound.
- [ ] Candidate evaluation is source-backed; deliverable-level withheld/partial outcomes are explicit; publication is atomic and access-checked. The verifier/bootstrap/publication SQL lifecycle and complete settled-answer path still require target PostgreSQL qualification with eligible, authorized evidence.
- [ ] Every provider attempt is fully metered, reconciled, and settled or conservatively held before result release according to the approved policy.
- [ ] SQL roles, migrations, queue behavior, progress SSE, recovery, and result publication are qualified on the target PostgreSQL/Supabase environment.
- [ ] A signed release decision names the exact build, migrations, policy, providers, data classes, payers, caps, tenant/cohort, and region.
- [ ] Any savings claim passes its independent preregistration, quality, coverage, latency, cost, and scope gates.

## Consequences

This decision preserves the owner's requirement to support both providers while keeping the UI truthful and simple. Fixture behavior remains useful for zero-egress plumbing work but cannot stand in for task completion. Provider adapters and persisted progress are implementation components, not permission to dispatch or publish. The remaining qualification gates are tracked in `BUILD_PLAN.md` and `docs/requirements-traceability.md`.

## Sources

- Owner decisions in the Codex project thread: both provider integrations, Supabase Vault, app-owned data-class taxonomy, local-only token counting, simple chat interface, and no fabricated behavior.
- [U-01 Noitra V4 Unified Master Engineering Implementation Specification](https://docs.google.com/document/d/1jgHs_-S_KpT73HMqfRhhlP2F6GFnN_7ihjD2g6eDj-M/edit?usp=drivesdk), phased build and release gates.
- [N4-15 Reliability, Security & Operational Readiness](https://docs.google.com/document/d/1vEs7FUfhIZ8XeaGcPGwoGGx6uh5QSveH7udFOpNvO-A/edit), controlled demonstration, production readiness, and acceptance gates.
- `docs/decisions/ADR-0002-supabase-vault-execution-credentials.md`.
- `docs/decisions/ADR-0005-provider-token-fit-evidence.md`.
