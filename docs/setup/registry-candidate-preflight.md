# Registry provider partition candidate preflight

The existing `db:build-registry-provider-partition-candidate` command checks a source-evidence JSON package against the registry contracts and the returned owner-review pages/receipts for OpenRouter inventory and route facts, then writes a deterministic, candidate-only summary. The provider-neutral `db:build-provider-partition-candidate` command applies the structural and evidence-binding checks to other providers without requiring OpenRouter-specific receipt types. It does not prove that source claims are true or owner-reviewed. Both modes are offline validation only: they do not read or write Supabase, independently verify supplied pages are current, publish a partition, approve a route, issue an entitlement, or make a provider request. A later persistence or approval operation must re-read current database rows and perform its own authorization checks.

## Run

Both paths must be absolute and outside the repository. The input must already exist; the output must not exist. The command refuses to overwrite an earlier evidence artifact.

```powershell
pnpm db:build-registry-provider-partition-candidate -- `
  --input "C:\Users\jisum\Documents\Codex\_noitra-codex-cache\review\partition-input.json" `
  --output "C:\Users\jisum\Documents\Codex\_noitra-codex-cache\review\partition-preflight.json"
```

For provider-neutral structural validation (for example, preparing direct BYOK evidence), use the new command with the same absolute-path arguments:

```powershell
pnpm db:build-provider-partition-candidate -- `
  --input "C:\Users\jisum\Documents\Codex\_noitra-codex-cache\review\partition-input.json" `
  --output "C:\Users\jisum\Documents\Codex\_noitra-codex-cache\review\partition-preflight.json"
```

The provider-neutral mode requires sealed inventory candidates, observations and any route candidate revisions to be structurally consistent and digest-bound. It deliberately does not require the OpenRouter owner-review receipt schema. Its output always says `candidate_only_no_route_authority`; it cannot be imported or interpreted as approval.

The input is strict JSON with these top-level fields:

- `schemaVersion`: `1`
- `providerId`, `providerKey`, `inventoryScopeDigest`
- `inventoryObservationIds`: IDs of the complete inventory observations
- `expectedModelIdentities`: the complete expected provider model identity set
- `inventoryCandidates`: one candidate per expected identity, each with the database `candidateDigest` and its source evidence
- `observations`: sealed observations bound to the provider and inventory scope
- `routeCandidates`: zero or more deployment, endpoint, capability, tariff, and charge-rule candidates
- `identityReview`: `{ page, receipt }` from the owner-authenticated model identity review flow; the page must say `reviewed`
- `routeFactsReview`: `{ page, receipt }` from the owner-authenticated route-facts review flow; the page must say `reviewed`

The registry contracts validate every field and reject unknown keys. Both receipt scan IDs, fences, manifest IDs, counts, ordered candidate-set digests, review times, and decision digests must agree with their corresponding pages. The identity and route-facts pages must belong to the same workspace. Provider model IDs must be unique. Inventory candidates must match the identity page's complete model IDs and captured claims; each inventory and route-fact set digest is recomputed from the ordered source candidate digests. Route candidates must refer to a model in the reviewed route-facts set and cite its reviewed observation. These are checks of the supplied artifacts; the CLI does not query the database to establish freshness or authenticity. The input file is capped at 128 MiB; the generated summary is capped at 16 MiB. Do not put API keys, database URLs, passwords, prompts, or provider responses in this file. Evidence references should point to the approved private capture records rather than embedding secret material.

The output records the input SHA-256, candidate bundle digest, source review receipt references, and input-set consistency. `inventoryInputConsistency: "one_candidate_per_expected_identity"` describes the structural one-to-one mapping; the reviewed page and receipt digests bind it to the supplied reviewed set. `providedIdentityRouteCoverage: "partial"` means at least one identity in the supplied set has no prepared route candidate; `"complete"` means every supplied identity has one. Neither value proves that the pages are still current, provider claims are true, routes are approved, or routes are executable. The artifact always has `authority: "candidate_only_no_route_authority"`.
