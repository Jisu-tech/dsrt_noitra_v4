# Registry source onboarding

This operator-only path records an explicit review for a public, credential-free source manifest and queues one bounded registry scan in the same database transaction. It does not parse captured bytes, publish model facts, approve a provider endpoint, or enable model execution.

## Required review evidence

Prepare a version 1 `RegistrySourceManifestV1` JSON file using the exact fields in `packages/contracts/src/v1/registry.ts`. The manifest must set `approvalState` to `approved` and `credentialRole` to `null`; its `manifestDigest` is SHA-256 over RFC 8785 canonical JSON of the same object with `manifestDigest` omitted. The operator must already have verified the official source, its exact HTTPS host and path allowlist, pagination contract, response schema revision, coverage scope, and fetch limits. Do not use account-authenticated or key-bearing registry endpoints in this scanner.

The review evidence digest is SHA-256 of the retained review record (for example, an approved internal review document). The CLI records the reviewer's Supabase Auth UUID and an uppercase reason code. The source review material itself must stay in the approved evidence store; the CLI accepts only its digest.

## Register and enqueue

After migration `20261127000005_registry_source_operator_onboarding.sql` has been applied, run:

```powershell
pnpm db:register-registry-source -- `
  --manifest C:\path\to\approved-public-source.json `
  --actor-id <reviewer-auth-uuid> `
  --reason-code SOURCE_REVIEW_APPROVED `
  --evidence-digest <64-character-sha256> `
  --slot-at 2026-11-27T18:00:00Z
```

The UTC slot must be on the hour at 00:00, 06:00, 12:00, or 18:00. The command checks the manifest digest, pins project `moikmkmowvizespxikas`, uses the configured PostgreSQL CA with strict TLS, and outputs only the manifest/job IDs and whether the operation was replayed. It never prints the database URI or captured payload.

Registration and queue insertion are atomic. Replaying the exact review and manifest is idempotent for the same source slot. A changed manifest or conflicting review evidence fails. The worker still validates the approved manifest, enforces its per-source limits and the global 50-page/20-MiB scan budget, and stores raw captures as unparsed evidence. Publication requires the separate parser, reviewer, and publisher workflow.

The manifest file is operator-authored configuration, not provider evidence. The evidence reference must support the review decision; this path does not automatically verify claims in the cited source or establish route eligibility.

## OpenRouter route fact candidates

Migration `20261127000014_openrouter_route_fact_candidates.sql` adds a separate append-only candidate table and a fenced scanner write RPC for official OpenRouter catalog metadata. The parser preserves context limits, modalities, endpoint paths, supported parameters, top-provider metadata, tokenizer label, and raw pricing strings. It does not turn catalog values into active capabilities or tariffs, and no execution code reads these candidate rows as route authority.

After the migration has passed hosted rollback qualification and exact-file push, run `pnpm db:register-openrouter-route-facts-source`. The command verifies current anonymous access and the bounded response shape, registers the separately reviewed `openrouter.public-route-facts` source, and queues a scan. The review evidence is [openrouter-route-facts-review.md](../registry-sources/openrouter-route-facts-review.md). A completed scan produces operator-reviewable candidate facts only; deployment, endpoint, capability, tariff, policy, entitlement, credential, and route evidence remain separate requirements.
