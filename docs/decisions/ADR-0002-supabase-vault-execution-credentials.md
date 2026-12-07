# ADR-0002: Supabase Vault for execution credentials

- **Status:** Accepted for implementation
- **Decision date:** 22 Nov 2026
- **Decision owner:** Product owner, in this Codex thread

## Context

The execution design supports both workspace-owned BYOK credentials and operator-managed pool credentials. The secret bytes must not be stored in application tables, exposed to browser roles, included in a route snapshot, or returned by normal authorization readers. Credential resolution must occur only after a one-use provider-send permit is consumed and current execution/credential authority is checked.

## Decision

Use Supabase Vault as the at-rest secret store. The owner selected this service in the project thread. The worker will resolve a provider credential through a narrowly scoped private PostgreSQL routine over its separate `noitra_worker_login` connection. That routine will return secret bytes only for an exact consumed permit and current authorized source, then the worker will hold the value in memory only for the bounded provider call.

The routine's security-definer owner may read `vault.decrypted_secrets`. Application logins must not receive direct access to that view. The resolver must bind the permit, worker, attempt, lease fence, proof digest, source kind, authorization reference, provider, operation, epoch, route-binding digest, and request deadline. It must create a secret-free lease record before returning the plaintext and must never make a lost response replayable.

For BYOK, `public.credential_handles.secret_ref` will contain an opaque Vault secret UUID reference, never a secret. For managed-pool credentials, an append-only mapping will bind the exact grant key and epoch to an opaque Vault secret UUID, provider, and deployment. BYOK and managed-pool mapping, revocation, audit, and payer scopes remain separate.

The worker login will only execute the credential-resolution and lease-release routines. The web login, browser roles, and ordinary application projections will not be able to read Vault or retrieve credentials. The worker will not use the Supabase `service_role` key. The existing HTTP broker client remains a generic unconnected adapter and is not the selected production secret path.

## Required implementation and evidence

- [x] Validate the `vault` schema/view and role grants on isolated Supabase PostgreSQL 17 before enabling the resolver. Local qualification confirmed the intended Vault view grants. The migrations are now hosted-applied through `20261126000031`; restricted web/worker database logins connect over strict TLS, while detailed hosted Vault privilege and runtime qualification remain open.
- [x] Add append-only managed-pool Vault-secret references scoped to grant key and epoch. Evidence: migration 70's `private.managed_pool_credential_secret_refs` and operator-only binding routine; migration 70 is included in the verified hosted 163-migration ledger. Runtime binding remains unqualified.
- [x] Implement an initial worker-only, consumed-permit-gated Vault resolver and secret-free lease/release/expiry records. Evidence: `private.resolve_execution_vault_credential` and lease commands in migration 70, plus `createSupabaseVaultExecutionCredentialResolverV1`; hosted-applied and connected to provider-dispatch source, but no end-to-end runtime or race qualification has passed.
- [ ] Deny stale run, lane, lease, permit, source, data-class, epoch, operation, provider, deployment, or route authority before decrypting.
- [ ] Ensure the only plaintext-bearing result is the one-time SQL response to `noitra_worker_login`; redact PostgreSQL and application logs.
- [ ] Add admin/user setup flows that create Vault secrets without returning them to browser JavaScript after submission, and store only their opaque IDs.
- [ ] Qualify duplicate/lost acknowledgements, concurrent resolve/release, revocation races, timeouts, worker crashes, expiry, and secret-canary logging on isolated PostgreSQL and hosted Supabase.
- [ ] Confirm the `noitra_web_login`, `noitra_worker_login`, `noitra_rpc_owner`, and platform roles have only the intended Vault view/function privileges.

## Consequences

Supabase Vault supplies encrypted storage and a database-native retrieval boundary, so an additional cloud KMS account is not required for the first provider integration. A Vault view is still a high-privilege plaintext boundary: broad grants, use of a project-wide service key, or a generic secret lookup function would violate this decision. A worker-only permit issuer now exists and is hosted-applied; provider traffic remains disabled until trusted classification authority, credential onboarding, settlement, cancellation/recovery, browser/provider qualification, and runtime/security review are complete.

## Source

- Owner selection in the Codex project thread: Supabase Vault.
- [Supabase Vault documentation](https://supabase.com/docs/guides/database/vault), including its encrypted storage and `vault.decrypted_secrets` view.
- [Supabase security guidance for Vault grants](https://supabase.com/kb/troubleshooting/revoking-privileges-on-storage-pg_cron-vault-and-extension-objects-has-no-effect-916576).
