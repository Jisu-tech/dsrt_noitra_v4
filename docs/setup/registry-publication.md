# Registry publication review and worker

## Database boundary

Migration `20261127000006_registry_capture_catalog_publication.sql` adds a publication transaction bound to one completed scan and its private captured pages. Migration `20261127000007_registry_publication_review_leases.sql` adds the immutable operator review, a database trigger that binds publication to the reviewed values, and publisher-only claim, renew, read, and fail RPCs.

The operator review pins the publication job, the complete partition IDs, the expected catalog head version, revision and expiry, approved policy revision, reviewer Auth UUID, reason code, and SHA-256 digest of the retained review evidence. The evidence file stays in the approved evidence store; the command accepts only its digest. Approval does not itself create route records or enable model dispatch.

## Publisher login

`pnpm db:provision-registry-publisher-login` creates or rotates `noitra_registry_publisher_login`, grants it only inherited publisher capabilities, prevents `SET ROLE`, and stores the generated connection URL in ignored `.env.worker`. The command also writes the non-secret Supabase URL and CA file path required by the standalone process. It prints only the role and privilege-check result. Re-running this command rotates the database password and updates `.env.worker`.

The publisher process uses `PUBLISHER_DATABASE_URL` and its own bounded database pool. It does not use the web or general worker login. It remains disabled unless `NOITRA_REGISTRY_PUBLISH_PROFILE=enabled` is set for its process. An enabled deployment must use `NOITRA_PRODUCT_PROFILE=live`, the pinned Supabase URL, and the CA path. Start it with `pnpm --filter @noitra/worker start:registry-publisher`; local development uses `pnpm --filter @noitra/worker dev:registry-publisher`.

## Review a prepared publication job

After a real approved source has been captured, parsed into complete evidence-backed provider partitions, and independently reviewed, invoke:

```powershell
pnpm db:review-registry-publication -- `
  --job-id <publication-job-uuid> `
  --catalog-key <catalog-key> `
  --expected-version <current-version> `
  --revision <revision-label> `
  --expires-at <UTC-timestamp> `
  --policy-revision-id <approved-policy-uuid> `
  --partition-ids <comma-separated-partition-uuids> `
  --evidence-digest <sha256-of-review-record> `
  --reviewer-id <reviewer-auth-uuid> `
  --reason-code <UPPERCASE_REASON>
```

The command targets the configured hosted project, requires the strict PostgreSQL CA, and prints the immutable review receipt. Database checks require the current catalog version, a complete partition for the captured provider/scope, complete inventory evidence from that exact scan, preserved prior providers, an approved policy, and a real Auth user reviewer. Replaying the identical review is idempotent; changing any pinned value conflicts.

The publisher worker processes only `ready` reviewed jobs. It renews a fenced lease, rereads the immutable review, and passes those exact parameters to the transaction. A database trigger independently rejects changed parameters or partitions. Captured JSON is never treated as route authority without versioned parsing and human evidence review. The worker build and separate hosted login are verified, but no source manifest, capture, ready job, or inference route exists yet.

## Review identity-only inventory candidates

Migration `20261127000012_registry_model_identity_review.sql` adds a separate, explicit operator review boundary for exact provider model IDs. It does not run automatically when a scan completes. An approved review creates only `provider_model_identities` rows with an unknown (`null`) family grouping and immutable links to the exact source candidate and observation. It creates no deployment, endpoint, capability, tariff, policy, entitlement, route binding, or permission to send a prompt.

After the migration is qualified and applied, open the exported report outside the repository and verify the provider IDs and evidence against its source and capture metadata. Only after a human reviewer approves that exact report, use:

```powershell
pnpm db:review-registry-model-identities -- `
  --review-report "C:\Users\jisum\Documents\Codex\_noitra-codex-cache\review\openrouter-inventory-<job-id>-v2.json" `
  --reviewer-id <auth-user-uuid> `
  --reason-code OFFICIAL_IDENTITY_INVENTORY_REVIEWED `
  --confirm IDENTITY_FACTS_ONLY_NO_ROUTE_AUTHORITY
```

The command requires the report to remain outside the repository, recomputes its candidate-set digest, hashes the exact report bytes, and asks the database to independently compare the scan, manifest, count, source observations, and candidate digest. The database records the reviewer and reason in an append-only receipt. Exact replay is idempotent; changing the report, reviewer, or reason conflicts. The command does not authorize provider egress. Do not run it until the report has actually been reviewed by the named Auth user.

## Current limits

Migration `20261206000004_registry_partition_candidate_import.sql` now implements an atomic, digest-bound import into candidate-only deployment, capability, tariff, and provider-partition revisions, with scan completion and full identity-review fences plus an append-only receipt. Migration `20261206000005_registry_candidate_import_row_lock_privileges.sql` grants only the column-level `UPDATE` privileges needed for PostgreSQL row locks. Hosted and isolated databases are at `260 / 20261206000005`. The importer does not activate candidates, publish a catalog, authorize routes, or permit provider sends. Use `pnpm registry:import-partition-candidate` only with a complete outside-repository evidence bundle and the explicit candidate-only confirmation; do not insert candidate rows manually.

The previously recorded hosted counts are dated snapshots, not current live counts. The selected `openai/gpt-oss-20b` owner identity receipt is based on the OpenRouter inventory candidate set; the app visibly labels its source `openrouter.public-models`. That confirms only the selected identifier as an OpenRouter source claim. It does not establish Groq account availability or Groq route facts. The BYOK account model list independently establishes only that a model ID was returned for that provider credential at discovery time; it is not a registry scan and cannot be imported as provider source evidence. The current registry scan worker and inventory parser require public, credential-free manifests (`credentialRole: null`) and reject authenticated manifests. Do not reuse an inference credential as registry scanner authority or relax this boundary. A Groq registry path therefore needs a separately designed and reviewed authenticated source-lease and evidence-provenance capability, or an authoritative public Groq source and parser, before Groq registry claims can be imported. The captured OpenRouter route-fact page is dated 27 Nov and displays raw pricing values only; it cannot establish a Groq tariff. Model dispatch remains gated; see the latest checkpoint in `BUILD_PLAN.md`.
