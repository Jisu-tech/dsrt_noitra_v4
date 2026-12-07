# Execution routing for dependent DAG nodes

**Status:** source implementation is present; end-to-end qualification and release remain open. The earlier dynamic per-node routing proposal is exploratory only. Provider execution remains disabled until valid dependent-node runs, recovery, settlement, publication, and runtime release gates are qualified.

## Current boundary

The plan contracts support topologically ordered DAGs, edge inputs, and final deliverables. `computePlanExecutionFrontierV1` can identify nodes whose dependencies have succeeded. The execution queue waits for predecessor jobs, and the artifact reader verifies a current lease, exact plan lineage, artifact digests, and private output bytes. The source and persistence path now composes bounded future-input route evidence with exact dispatch reconstruction; end-to-end qualification and release remain open.

For nodes with edge inputs, `renderVerifiedRoutingPlanPromptsV1` emits only a schema-pinned future-input bound and does not fabricate a prompt. N4-07 does not require the future bytes at route time: it requires exact counts for fixed fields and validated upper bounds for bounded future fields, then requires N4-08 to rebuild and recount the actual request at dispatch. The implementation represents that split explicitly; no placeholder is sent or recorded as exact prompt evidence.

### Route-time schema-source gap confirmed (28 Nov 2026)

The plan already carries a per-node `maxMaterializedBytes` bound, but route search does not currently receive the approved output-schema bodies needed to prove which future representations it may admit. The only current schema reader, `private.read_execution_output_schema_v1`, is scoped to an already-created leased model-node job and route binding (`supabase/migrations/20261123000041_execution_output_schema_source.sql`); routing occurs before either exists. It cannot be reused as a route-time proof.

Migration `20261128000001_routing_plan_output_schema_source.sql` and `apps/worker/src/routing-plan-output-schemas.ts` implement the approved output-schema source: under the current routing lease, the read binds to the exact candidate digest, covers every distinct edge port, and verifies canonical bytes/digests and each producer's materialization limit. The migration is installed on the hosted project; route-worker use is implemented. A valid dependent-node execution has not been qualified end to end.

`packages/contracts/src/v2/future-input.ts` now defines a digest-sealed `FutureInputPromptByteBoundV1`. `packages/execution/src/prompt-renderer.ts` derives a prompt UTF-8 byte ceiling without synthetic future content: it renders the fixed inputs with empty edge values, then adds six bytes per possible future UTF-8 output byte for the renderer's canonical JSON string. It also runs both currently supported canonical provider serializers on that fixed prompt and adds a conservative 36 bytes per future byte to account for both JSON escaping layers. The bound pins the provider serializer revision, candidate/plan/node scope, fixed-input digest, schema snapshot digest, output schema revisions/digests, summed future-output bytes, and the conservative six-class upper set from the app-owned taxonomy. Worker evidence carries this bound, and route search verifies its digest and exact edge/limit binding.

This byte-bound contract does not by itself establish route cost or authorize a dispatch payload. The planning helper derives a separate versioned context-fit receipt by using the provider-request byte ceiling as the local token ceiling and applying the exact-profile empirical provider-usage margin. The receipt binds the future-input bound digest, model/API/adapter/tokenizer profile, calibration policy and sample set, output budget, context limit, and expiry. Its assurance explicitly says empirical margin, not guarantee. A separate classification envelope binds the complete six-class possibility set to the same future-input bound and taxonomy digest; its dispatch verifier checks that the exact prompt classification is a subset of that set.

The worker prompt-evidence projection returns exact rendered prompts for independent nodes and sealed byte/schema bounds for dependent nodes. The calibrated V2 route search consumes one exact request or one future-input fit receipt per model route. It checks the candidate, route, schema, edge, provider serializer, tokenizer, calibration, tariff, cost, classification envelope, and deadline pins before optimizing a complete route assignment. The selected search input, fit receipts, cost envelopes, and future bounds are persisted together in the immutable calibrated route selection. Migrations `20261128000002_execution_data_classification_dispatch_proof.sql` and `20261128000003_execution_node_route_authorization_v1.sql` add database checks for the exact dispatch classification proof, future-fit evidence, predecessor-artifact pins, and node-route authorization. Both are present on the hosted ledger through migration `20261129000001` (ledger count 201).

At dispatch, the execution consumer rebuilds exact predecessor text from digest-verified artifacts, reconstructs the provider request, reclassifies the exact content, recomputes calibrated fit, and compares it with the persisted future-input bound and route authorization before permit issuance. This closes the former source/persistence gap that rejected every dependent node at route search. It does not release dependent model runs: valid end-to-end schema/artifact cases, cancellation and recovery races, charge settlement, evaluation/publication, and live PostgreSQL runtime qualification remain outstanding. Missing, ambiguous, unapproved, unsupported-media, or over-limit schemas still fail closed.

Dispatch must then rebuild the prompt from the verified predecessor artifacts and enforce that the exact provider payload, local token-fit evidence, data-class set, output ceiling, and cost/deadline exposure are each within the admitted envelope before issuing a send permit. The route-time bound is not permission to truncate or substitute predecessor data.

## Controlling N4 route contract

The earlier per-node route-search lifecycle was an implementation hypothesis, not a requirement from the controlling N4 specifications. It conflicts with N4-07, which routes and binds a complete validated N4-05 plan before N4-08 execution. Do not build or enable dynamic per-node provider selection from that hypothesis without an approved, versioned N4 contract change.

N4-07 explicitly defines how to handle future dependency values: route-time fit uses exact counts for fixed fields and validated upper bounds for bounded future fields; at dispatch, N4-08 renders the actual dependency outputs and recomputes fit with the pinned adapter/tokenizer. If the actual request exceeds the admitted bound, execution stops. Hard evidence is never silently truncated. The implementation target is therefore:

1. Keep plan-candidate selection, complete route assignment, capability checks, tariff evaluation, and atomic allocation in the existing pre-execution N4-07 decision.
2. For each edge-input prompt, derive a conservative serialized-size envelope from the declared output schema and predecessor maximum materialized bytes. Reject unbounded or unsupported future fields. Include context, framing, serializer overhead, output budget, and provider-specific limits.
3. Bind model/deployment, adapter and tokenizer revisions, prompt renderer revision, resource upper bound, data-class policy, tariff, credential epoch, and total allocation. This is admission evidence; it does not claim future prompt bytes are already known.
4. After direct predecessors succeed, read immutable manifests under the execution lease, check plan/run/lane and port lineage, fetch private bytes, and verify lengths and digests before rendering the exact prompt.
5. Reclassify the exact prompt under the pinned policy and recheck live consent/controls. Rebuild the provider payload and local fit estimate with the bound adapter/tokenizer. If actual bytes, classes, context/output fit, cost exposure, or deadline exceed the binding, stop before dispatch.
6. Persist the exact request proof and predecessor artifact digests. Issue and consume a one-use permit only after revalidating the binding, lease fence, credential epoch, and current controls.
7. Persist outputs immutably with exact predecessor identities. Completion atomically records the artifact and exposes children only after every dependency succeeds. Failure cancels active siblings cooperatively, preserves known outcomes, retains holds for ambiguous sends, blocks descendants, and continues settlement reconciliation.
8. Assemble declared final ports and run deliverable-level verification before publication. Do not expose intermediate artifacts unless policy permits it.

If a schema or provider surface cannot be given a validated future-input bound, that route is ineligible. Do not substitute a fabricated prompt or an unapproved dynamic route search. See [N4-07 PTIS Route Selection Cost Bounds and Reservations](https://docs.google.com/document/d/1IHjHGC1_rlyC0kXQzdDr5T-v1v3OFLLg/edit) and [N4-08 Provider Execution BYOK and Settlement](https://docs.google.com/document/d/12oTmgjnSXKS3OjezjBeQcEqaGM_uFaBR/edit).

## Persistence and route identity

For the hypothetical dynamic-routing extension only, one global route binding would be too broad and node-scoped route authorizations would be needed. That is not the current N4 implementation target. The current product contract keeps one immutable complete-plan binding and requires dispatch-time checks against its bounded future-input evidence.

### Existing schema constraints confirmed during implementation (26 Nov 2026)

The current binding/artifact identity cannot be reused as a staged-node identity without a coordinated schema redesign:

- `public.route_bindings` is unique on `(workspace_id, run_id, lane_id, stage_generation)`, so one lane stage currently has exactly one route binding.
- Every `private.execution_node_jobs` row is pinned to that binding, and the queue's unique key is `(workspace_id, route_binding_id, node_id)`.
- Migrations 28–31 add a stable plan-execution identity for artifact ancestry across route stages. Each artifact remains tied to its own job and binding; cross-stage parent/child validation requires the same plan identity, run, lane, and exact declared edge.
- Migrations `20261126000027` and `20261126000030` validate direct-parent artifact identities under the stable plan-execution identity before permitting attempt or send-permit insertion.
- `private.calibrated_route_selections_v2` is keyed to one route decision/binding pair; the current route search creates prompt and fit evidence for the plan before any node runs.

A dynamic “one binding per node” extension cannot be implemented by only adding multiple route bindings: it would violate current uniqueness and foreign-key assumptions. Migrations 28–31 add the plan identity needed for cross-stage lineage, but do not create route authority. Under the current N4 contract, preserve one immutable complete-plan binding and add bounded-future-input evidence plus exact dispatch-time fit/classification checks. Do not edit already-applied migrations or relax the existing gate.

### Exploratory dynamic-routing migration boundary

This section describes a possible future extension only. It is not the implementation target unless the controlling N4 documents are versioned to approve it.

The migration is not complete if it only adds an authorization table. It must update the producer and consumer of every affected identity atomically:

1. **Stable plan execution:** use an immutable execution identity scoped to workspace, run, and lane, pinned to one plan digest and source-evidence digest. Stage generations describe route/lease epochs, not distinct DAG identities. This identity is shared by every local/model node and every artifact in that DAG.
2. **Ready-node routing queue:** persist a routing job for a model node only when its exact predecessor jobs and artifacts have succeeded. Claim, heartbeat, reaper, cancellation, idempotency, and fencing rules must be independent from provider execution leases. The route worker reads the same verified predecessor bytes used by prompt reconstruction.
3. **Node route authorization:** append one immutable authorization per selected node attempt generation. It contains the exact prompt/request digest, predecessor artifact digests, classification and policy evidence, endpoint/deployment/credential epoch, local token-fit receipt, tariff/cost envelope, selected option, and bounded budget allocation. Retry or re-route creates a new record; it never mutates or silently replaces an authorization.
4. **Execution queue activation:** local nodes may become ready when their dependencies succeed. Model nodes remain unrunnable until a current node authorization exists. Route selection failure blocks descendants with a persisted reason; it must not create a send permit.
5. **Artifacts and attempts:** replace shared-binding ancestry as the plan-lineage key with the stable plan execution identity. Bind model attempts and permits to both that identity and the exact node-authorization digest. Continue checking predecessor artifact digests at attempt insert and permit issue/consume.
6. **Transactional lifecycle:** node success must persist the artifact and expose newly-ready children in one transaction. Failure/cancel must close descendants, cancel active siblings cooperatively, preserve ambiguous provider outcomes and holds, and let the existing settlement/recovery machinery reconcile before release.
7. **Forward compatibility:** preserve existing binding-based rows and readers for stored executions. Use new versioned RPCs/contracts for staged execution; migrate no historical artifact identity and do not alter already-applied migrations.

The stable plan execution must become the DAG/job/artifact identity; the current route binding can remain the admission and aggregate-hold anchor for the lane. A node's selected provider route belongs in a separate immutable node authorization. The new path must not fabricate a provisional `route_bound_nodes` provider choice just to satisfy its current non-null constraints. It needs a plan-node queue/materialization source independent of provider selection, and a versioned permit gate that requires the current node authorization digest. Existing binding-based queue and permit RPCs remain available only for legacy execution rows during rollout.

The code-level migration surface has now been traced:

- `private.queue_execution_nodes_from_route_outbox()` both insists that every plan node already has a `route_bound_nodes` row and creates the entire DAG's execution jobs at once. A staged path needs a parallel versioned materializer based on the pinned plan, with no provider choice required for a waiting model node.
- `private.claim_execution_node_job()` derives its deadline from `route_bound_nodes`; a staged claim must derive its bounded deadline from the plan-node contract until a route authorization is attached, then use the earlier of the node and authorization deadlines.
- `private.validate_execution_attempt_route_binding()` checks provider and token ceilings against the eager bound node. The staged attempt validator must instead require the exact `execution_node_route_authorization` for the claimed node and validate all request, model, fit, cost, credential-epoch, and predecessor pins against it.
- `private.execution_attempt_input_artifacts_match_v1()` currently finds parent jobs only when they share `route_binding_id`; the V2 lineage check must find parents by stable plan-execution identity while preserving exact run/lane/stage and succeeded-state checks.
- `private.issue_execution_send_permit_with_endpoint()` and its consume RPC must include the same immutable node-authorization digest and revalidate current credential/policy/route epochs at both issuance and consumption.

### Current migration implementation boundary (26 Nov 2026)

Migrations `20261126000028` through `20261126000031` are authored and replayed on the isolated PostgreSQL 17.11 qualification database. Migration 28 creates one plan identity per workspace/run/lane, records the origin stage, backfills jobs from any matching routed stage only when the verified plan digest agrees, and attaches that identity to artifacts. Migration 29 uses the plan identity for predecessor readiness across stage generations, wakes downstream route jobs when a predecessor succeeds with its artifact present, and gates dependent execution claims on an `authorized` route-job state and digest. Migration 30 changes the attempt/send-permit predecessor-pin check to resolve parent jobs and artifacts by that plan identity. Migration 31 changes artifact persistence and reads, and activates cross-stage child jobs after parent completion. It guards the replacements using exact prior routine-definition digests and predicate-count checks. The execution package verifier also allows parent/child artifacts to have different route bindings and stage generations while requiring their plan digest and workspace/run/lane to match.

This is not an operational dynamic router. Route-node materialization still relies on the existing route-bound-node plan shape, and the route-job queue has claim/read/renew/recovery but no worker or authorization producer. More importantly, dynamic node routing is not required by current N4. Migrations 28–31 are lineage groundwork only. The controlling-path blocker is conservative fit/classification authority for future edge inputs plus exact dispatch-time reconstruction and enforcement. Keep model execution disabled until that path, runtime settlement, cancellation/recovery, and publication are qualified.

### Existing routing handoff and integration boundary

The current call graph fixes the required integration point:

1. Planning publishes a `route_handoff_outbox` row, whose trigger creates a `private.routing_jobs` row.
2. `apps/worker/src/routing-worker.ts` claims that whole-run routing job and calls `buildRoutingJobSearchV2`. That runner searches plan candidates and model-route combinations before any execution node runs.
3. `persistRoutingSearchV2` persists one selected decision and binding for the plan, then writes a `route_execution_outbox` row.
4. `private.queue_execution_nodes_from_route_outbox()` reads that already-selected plan and requires a matching `public.route_bound_nodes` row for every plan node before it creates execution jobs.

The current whole-plan route search runs at the intended pre-execution boundary. Its missing behavior is not a second per-node search branch: it is safe reservation/fit for bounded future inputs, followed by exact dispatch-time reconstruction and refusal if the actual request exceeds that authority.

Any dynamic-routing extension would need a distinct server-only contract and a controlling N4 revision. Under the current contract, the immutable whole-plan binding remains authoritative; dispatch must reconstruct exact prompt bytes, recompute fit, enforce the bound route’s data-class and cost envelopes, and reject stale or over-bound requests before issuing a permit.

Do not switch existing RPCs in place for historical rows. Cross-stage artifact lineage can use the stable plan identity added in migrations 28–31, but that identity is not route authority. The production path still requires exact dispatch-time fit/classification checks against the immutable route binding before send.

Before enabling a dependent model node, prove that its bounded future-input evidence covers allowed outputs, the exact dispatch-time request is reconstructed and checked before send, current lease fences are verified by artifact/permit RPCs, cost holds cover all allowed paths, and duplicate queue deliveries cannot create a second provider send. Qualify concurrent roots/dependencies, lease expiry, cancellation, and ambiguous-send recovery on PostgreSQL 17 before hosted rollout.

Any new schema work must follow the controlling N4-05 through N4-10 requirements and U-01 integration contract. Existing applied route-binding migrations must not be altered in place on hosted databases. New timestamped migrations require PostgreSQL 17 qualification before hosted application.

## Release boundary

The fixture path, single-node Work publication, or `settlementEligible: false` comparison does not qualify dependent model execution. Keep dependent model nodes unavailable until conservative route-time envelopes, exact dispatch-time reconstruction, settlement, cancellation/recovery, publication, and PostgreSQL behavior are implemented and qualified. No cost-saving claim follows from DAG support alone.
