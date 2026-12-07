# ADR-0004: Build routing options from authenticated catalog sources

**Status:** Accepted for implementation; production enablement remains gated on source, database, and runtime qualification.  
**Date:** 22 November 2026

## Context

N4-06 assigns the registry ownership of verified deployment identity, capabilities, tariffs, entitlement, and revocation. N4-07 assigns route matching, fit, quality, exposure, and allocation to the routing layer. Its worker must derive candidates from a pinned catalog and current run authority. The application already has strict `RouteOptionV1`, route-search, cost-envelope, qualification, and atomic persistence contracts, but there is no worker-only catalog-source reader that supplies them. The registry schema has source tables for deployments, endpoint configurations, capability assertions, tariff revisions and charge rules, route health, controls, grants, effective BYOK bindings, and published catalog partitions.

The registry does not contain an authoritative route-option table. Creating one would duplicate catalog and policy authority. Hashing a caller-provided option list would prove only that the list stayed unchanged, not that it came from the registry.

## Snapshot-independent deployment revisions

The versioned `DeploymentRevisionV1` is independent of a catalog snapshot. A deployment revision may be prepared before publication and becomes selectable only through membership in a complete provider partition pinned by the quote's catalog snapshot. Therefore, a deployment revision's catalog identity is established by `catalog_snapshot_partitions` → `registry_provider_partitions` → `registry_partition_deployments`, not by a guessed snapshot association on the deployment row.

The legacy SQL column `deployment_revisions.catalog_snapshot_id` is still `NOT NULL`, and several older source readers use it as a snapshot membership check. Before importing registry revisions, a forward migration must make the legacy association optional for new rows while preserving existing values, then replace every active reader that relies on the column with an exact join through the pinned snapshot's provider partition and deployment membership. Do not assign a candidate deployment to a guessed, bootstrap, or unrelated snapshot to satisfy the legacy constraint. Candidate revision state, endpoint approval, capability/tariff review, route health, partition completeness, publication review, and credential entitlement remain separate fail-closed gates.

The affected reader/release functions identified in source are `private.read_work_quote_route_authority`, `private.issue_byok_credential_entitlement_v1`, `private.read_execution_provider_endpoint_source`, `private.publish_evaluated_lane_result`, and `private.read_work_byok_baseline_route_source_v1` (including its War Soul route). Adapter-specific entitlement/route SQL introduced in `20261129000005_execution_fireworks_xai_sql_gate_support.sql` must be covered too. Each replacement must prove membership in the exact quote-pinned `catalog_snapshot_partitions` row, a complete matching provider partition, and an eligible `registry_partition_deployments` row; the deployment ID and capability revision must match the route binding. The published snapshot's expiry, digest, policy, head, current revocation/control state, and existing lease checks remain mandatory.

## Decision

Implement a lease-fenced, worker-only source reader and a deterministic projection builder. Derive options for one verified plan candidate from its node requirements and the immutable catalog revision pinned at admission, joined to current route controls and authorization. Do not accept route options, current-state booleans, token ceilings, prices, qualifications, or grants from the browser or an unverified worker payload.

The projection is eligible only when all fields required by `RouteOptionV1` have source-backed values. A missing, stale, ambiguous, unsupported, or expired fact excludes the route with a stable internal reason. If no complete assignment remains, persist the normal blocked route decision and make no provider call.

## Source mapping

| Route input | Authoritative source |
| --- | --- |
| Snapshot identity, digest, publication, expiry | Quote-pinned `catalog_snapshots` row and its published partition set |
| Provider/model/deployment identity and revision proof | `deployment_revisions`, provider/model identity tables, deployment observation links, and partition membership |
| Provider endpoint and API surface | Approved `registry_endpoint_configs`; the executor's supported surface-to-adapter mapping is a fixed versioned implementation contract |
| Plan node and hard capability requirements | Digest-verified selected `PlanCandidateV1` node and `capabilityRequirementIds` |
| Capability status, value, freshness, and evidence IDs | Exact deployment `registry_capability_revisions`, assertions, evidence links, and observation records |
| Current route availability | `route_controls` epoch, current health record, catalog/deployment lifecycle, and current run/lane state |
| Managed authorization | Workspace, mode, deployment, policy, payer, operation, data-class, grant epoch, validity, and latest grant event |
| BYOK authorization | Quote-pinned effective route binding, owner-scoped credential handle/epoch, and latest positive operation entitlement |
| Tariff and included/charged usage | Exact deployment/region tariff revision, rate lines, tariff charge-rule set, and source observations |
| Quality gate | Current qualification matching route/deployment, recipe, task-stratum digest, verifier revision, and routing-policy thresholds |
| Token and request fit | Exact server-rendered provider prompt plus a versioned local tokenizer/certified counter and route capability assertions; byte count alone is not a token estimate |
| Cost ceiling and payer/window | Pinned route cost model, charge rules, verified per-dispatch usage bounds, quote-pinned account/budget buckets, and exact rational pricing |
| Data classification | The app-owned classifier receipt recomputed from the exact rendered request, checked against the approved policy and selected authorization source |

The source reader returns bounded, secret-free evidence and timestamps. It never returns a Vault secret, prompt text, provider credential, or account secret. The projection builder validates each source record with the existing registry and planning contracts, then emits stable option ordering and provenance references.

## Work and release order

1. Add the fenced SQL source reader and worker response contract. It must recheck the live routing lease, workspace/run/lane, selected plan candidate, quote pins, snapshot expiry, and cancellation state in the read transaction.
2. Add the typed projection builder. Preserve each source record's ID, digest, effective time, validity, evidence IDs, and current control/grant epoch through route-option construction.
3. Add source-backed token-bound evidence and tariff/cost-envelope derivation. Unsupported tokenizer or charge treatment makes that route ineligible; no heuristic or default price is permitted.
4. Add task-stratum qualification matching and mandatory independent-verifier checks. An absent qualification cannot be inferred from capability support or provider marketing.
5. Connect the verified profile, quote authority, task evidence, prompt renderer, projection, bounded route search, binding builder, and one transactional `persist_route_selection` call.
6. Qualify migrations, grants, stale/revoked/expired sources, concurrent revocation, blocked decisions, retry/replay, cost arithmetic, and no-egress behavior before any live routing flag can be enabled.

## Explicit non-goals and safeguards

- Do not introduce a second editable route catalog or expose internal route facts to the browser.
- Do not fabricate model limits, route health, qualification, prices, token counts, data consent, or savings.
- Do not use a newer catalog snapshot to replace the quote-pinned snapshot; current revocation and safety controls can still block the old pin.
- Do not interpret a route-selection digest as source authentication.
- Do not enable provider dispatch when route-source projection or cost/quality evidence is unavailable.
- Keep user-facing status coarse and based only on persisted lifecycle events; never display private model reasoning.

## Acceptance evidence

The decision is implemented only when a worker claim can read the current pinned source set, produce route options exclusively from validated source records, derive exact fit and resource envelopes, persist a selected or blocked decision atomically, and survive PostgreSQL/runtime qualification. Until then, route search and option sealing remain kernels, not production routing.
