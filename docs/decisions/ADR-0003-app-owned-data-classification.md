# ADR-0003: App-owned data-classification taxonomy

- **Status:** Accepted for implementation
- **Decision date:** 22 Nov 2026
- **Decision owner:** Product owner, in this Codex project

## Decision

Noitra owns a versioned data taxonomy and deterministic server-side text classifier. The classifier runs over each exact text-only provider prompt produced by the trusted prompt renderer and is rerun against the exact serialized request body before that node's execution attempt is prepared. Each model-routed plan node carries its own receipt; route-wide class and digest fields are an aggregate summary and never substitute for the selected node's receipt.

Every non-empty model request is classified as `workspace_private`. No request or client may label content `public` or remove that base class. Deterministic rules may add `personal_data`, `credential_material`, `financial_data`, `health_data`, and `security_sensitive`. Required classes use a unique, sorted canonical set. The taxonomy revision, digest, classifier revision, content digest, and matched rule IDs form a content-free receipt. The sorted per-node receipt set is persisted with the route decision, and the selected node's receipt digest and classes are pinned in its route binding and execution proof.

| Class ID | Classification basis |
| --- | --- |
| `workspace_private` | Always applied to model-bound task and workspace text. |
| `personal_data` | Recognized direct identifiers such as email, phone, and US SSN patterns. |
| `credential_material` | Recognized private keys, bearer tokens, common provider/source tokens, and named credential assignments. |
| `financial_data` | Luhn-valid payment-card patterns or explicit financial-record context. |
| `health_data` | Explicit health-care or medical context terms. |
| `security_sensitive` | Private-key material or explicit vulnerability/incident-response context. |

Routing must require every class in the selected node's request receipt to be included in the current provider authorization. Class allowlists are positive authorization; an omitted class denies the route. Unknown, malformed, unsupported, or non-text payloads fail closed. There is no fallback to a less restrictive class.

## Limits and safeguards

The rule set is a deterministic routing safeguard. It is not a complete PII detector, a semantic classifier, a legal or regulatory assessment, or a compliance attestation. It can miss sensitive content; therefore the universal `workspace_private` class remains mandatory, and route policy must explicitly authorize sharing that content with a provider. High-sensitivity rule matches add restrictions; they never reduce the baseline.

The current implementation covers the repository's strict text-only OpenAI Chat Completions and Anthropic Messages request bodies. Other modalities and unrecognized request shapes are rejected before attempt preparation. Receipts persist hashes, taxonomy/revision identifiers, classes, and rule IDs only; they do not persist prompt text or matched substrings.

## Remaining implementation

- [x] Publish the versioned taxonomy and deterministic text-payload classifier.
- [x] Recompute classification from the exact provider payload before preparing an attempt; deny any mismatch with route-bound classes or digest.
- [x] Require per-node classification receipts in route-search inputs, persist the ordered receipt set in the route-decision input snapshot, bind each selected model node to its own receipt, and have attempt/permit database guards compare the exact node ID, digest, classes, and classifier/taxonomy revisions. Evidence: `RouteSearchInputV1`, `packages/planning/src/binding.ts`, and migrations `20261123000006`, `20261123000007`, and `20261123000009`. These checks establish internal consistency; they do not authenticate the classifier's source input.
- [ ] Connect the per-node prompt classifier and route-input builder to the fenced worker readers, then qualify that the persisted selected-node receipt exactly matches the final request payload through attempt preparation and permit issuance.
- [ ] Add current policy/consent controls, per-workspace class allowlists, review UI, and rollback/retirement behavior for taxonomy revisions.
- [ ] Qualify rule coverage, false-positive behavior, malformed payloads, version changes, exact-payload parity, and sensitive canaries without logging content.

## Consequences

The app-owned class set and detector revisions can evolve without depending on an undefined external taxonomy. Until the fenced route worker constructs route inputs from trusted rendered prompts and the full request path is qualified end to end, external-provider dispatch remains disabled. Permit issuance checks consistency with the persisted per-node receipt, while the final worker boundary independently reclassifies the exact serialized provider payload. The universal private class allows explicit route consent for ordinary workspace content while additional recognized classes can narrow eligibility.
