# ADR-0007: Explicit BYOK route selection in Work mode

- **Status (30 Nov 2026):** Accepted product scope; quote-time BYOK authority, two-lane admission, explicit route selection, and raw-baseline plus Noitra assessment/planning/route-search paths exist in source. Hosted PostgreSQL 17.12 has 219 applied migrations through `20261130000014`. The owner model-identity review RPC exposes the latest complete `openrouter.public-models` set (476 entries in the current scan) with a 10,000-item bound; route facts remain separate. The current hosted audit reports no owner reviews, provider credentials, account model snapshots, approved executable routes, or effective BYOK bindings. The release flag remains false. Successful/ambiguous provider settlement, output publication, runtime qualification, and route evidence remain pending. See the current active build audit in `BUILD_PLAN.md`; older counts below are historical snapshots.
- **Decision date:** 26 Nov 2026
- **Decision owner:** Product owner, in this Codex thread

## Context

The N4-12 product specification defines Work as managed-pool routing and War as a comparison experience. The product owner has now explicitly requested a BYOK-first testing flow in Work as well as War: add a provider key, choose a provider-listed model, submit a task, and inspect a raw result alongside the Noitra-amplified result. Managed automatic routing remains part of the product. This is an intentional extension to the N4-12 Work contract, not a reason to weaken the existing route or credential authorization rules.

Current code distinguishes provider account model discovery from route authorization. The 27 Nov hosted audit found no saved credentials, approved endpoints, deployments, capability or tariff revisions, route controls, policies, entitlements, or effective BYOK route bindings. Therefore neither a model appearing in a provider account list nor possession of a key is sufficient authority to send user content.

## Decision

1. Work exposes two explicit route choices: managed automatic routing and an owner-selected BYOK route. Managed automatic routing remains the default when available. The BYOK choice is unavailable unless its exact route passes all admission checks. The UI must not silently fall back between these choices.
2. A BYOK choice pins the workspace, owner, credential handle and epoch, provider, exact model identifier, deployment and endpoint revisions, supported operation and modalities, region, tariff, data policy, route-control epoch, and data-class authorization. Quote, plan, request proof, run, and every provider attempt must preserve and revalidate those pins.
3. Provider account catalog data is discovery evidence only. An executable BYOK route additionally needs an operator-approved deployment identity and endpoint, verified request/response adapter, capability and context evidence, current tariff and cost bounds, routing-policy approval, and a current credential entitlement. No catalog entry, model name, capability, rate, or route may be synthesized to make a choice appear available.
4. Raw and Noitra results are distinct authorized lanes. The raw lane sends the user's original task under a dedicated permit. The Noitra lane sends only the exact, bounded, policy-checked rendered request associated with the approved amplification plan. Each dispatch has its own durable intent, single-use permit, attempt record, cancellation/recovery handling, usage capture, cost bound, and settlement status. Ambiguous sends are never replayed automatically.
5. Both lanes may use the same pinned BYOK model only when its registered adapter and capability evidence support both requests; each send is charged and accounted for independently. A different model or payer is allowed only when the interface discloses the exact route and the quote independently authorizes it. No comparison or savings claim is shown unless both outputs and their cost/quality evidence are complete and comparable.
6. Work remains a simple chat surface. Route choice, provider/model, and payer are visible before submission; progress uses only persisted, allowlisted system events. The interface never displays fabricated token streams, private chain-of-thought, or a synthetic response as a provider result.
7. Live BYOK Work remains disabled until the Work/raw baseline decision and binding contract is implemented, the worker rechecks current credential/route/policy authority immediately before send, and adapter, fault, settlement, publication, and target PostgreSQL/Supabase qualification gates pass. Adding admission alone does not enable dispatch.

## Consequences

- The current v1 Work quote/admission path remains managed-only. The v2 Work quote contract and quote RPC pin explicit BYOK selection, and migration `20261126000018_work_byok_two_lane_admission.sql` consumes that quote and creates both lanes with policy-owned holds. Migrations 18–31 are applied on hosted PostgreSQL 17.12; migration 26–31 qualification and application are recorded in the current build snapshot. The qualification found and fixed role/privilege errors in migrations 19/20 and a syntax error in migration 24. Mutating old applied migrations is not acceptable.
- Work v2 carries explicit route source pins. The Noitra lane enters the existing assessment/planning/route-search path, whose route-candidate projection binds it to the selected BYOK model; the raw lane uses a separate plan-free baseline route decision. Both routes remain runtime-unverified because there are no approved hosted route records or user-owned provider credentials.
- The route registry must remain empty until authoritative deployment, tariff, capability, policy, and endpoint evidence is supplied and approved. This is a real availability constraint, not an invitation to seed demo routes.
- Provider model discovery and BYOK key management are useful prerequisites, but they do not constitute an executable end-to-end BYOK product.
- Work-managed auto-routing and War comparison retain their separate semantics and payer disclosures. Route selection must be pinned before any content egress.

## Required implementation and release evidence

- [x] Add version-2 Work quote/admission request contracts for `managed_auto` and `byok_model` choices. The BYOK request binds the chosen credential handle, epoch, effective route-binding ID, and exact provider-listed model ID into the proposal digest. The quote API and SQL persist the BYOK route pins and proposal digest; admission still does not consume the v2 contract.
- [x] Add forward SQL migrations `20261126000012_work_byok_quote_authority.sql` and `20261126000013_work_byok_quote.sql` for exact Work BYOK quote pins and a provider-direct quote response. They revalidate route authority and preserve the exact selected model; they do not create raw/Noitra run lanes or authorize execution.
- [x] Add v2 Work BYOK run admission that replays the exact quote and rejects stale credential, route, policy, and intake authority. Its transaction is source-complete and migration 18 is hosted-applied. The v2 quote API accepts BYOK only; managed-auto remains on the existing v1 path.
- [x] Add approved model selection using account-list entries joined to eligible route-registry records; never permit an account-list-only model to execute. A secret-free route-options reader returns only models joined to the current credential epoch and approved active route authority on the two worker-supported surfaces. The Work UI loads these options and the v2 quote/admission contract carries the exact selection. Source integration is present; dispatch stays disabled unless `NOITRA_WORK_BYOK_PROFILE=enabled` is set after release qualification.
- [ ] Qualify the complete Work BYOK run through both lanes and the existing Vault lease, send-permit, attempt, cancellation, bounded-stream, output-validation, usage, and settlement lifecycle. Source code now has a plan-free raw baseline worker and a Noitra lane through normal assessment, planning, route search, and model execution, pinned to the same BYOK route. Migrations 18–25 are hosted-applied, but no provider call, usage reconciliation, or output pair has been verified.
- [ ] Preserve the raw and amplified lane records and provenance; disclose provider/model/payer for each lane; show comparison metrics only when evidence supports them.
- [ ] Qualify provider success, definitive rejection, known-not-sent, timeout before send, ambiguous send, cancellation, revocation, oversized output, context-limit failure, rate limits, and settlement reconciliation on PostgreSQL 17/Supabase and with user-owned provider credentials.
- [ ] Keep live route dispatch disabled until these gates pass; make system status report the exact unavailability reason without claiming that key storage equals model execution readiness.
- [x] Add a default-off server release flag for Work BYOK. The v2 quote/admission APIs require it, and the Work page only offers the BYOK selector when the server provides the enabled capability. The flag is not evidence that qualification has passed and must remain disabled until all preceding gates pass.

## Sources

- Owner's explicit request in this Codex project: BYOK testing in Work and War, provider/model selection, raw versus amplified output, with managed routing retained.
- [N4-12 Work Mode and War Mode Product Experience](https://docs.google.com/document/d/17OcFFtzOTFGJe5o6DSjubjQQUAB17RGl/edit) (Work is managed-pool by default; separate comparison and disclosure requirements).
- `docs/decisions/ADR-0002-supabase-vault-execution-credentials.md`.
- `docs/decisions/ADR-0004-route-catalog-projection.md`.
- `docs/decisions/ADR-0006-execution-profiles-and-truthful-progress.md`.

