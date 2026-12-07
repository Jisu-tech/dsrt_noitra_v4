# Execution credential broker contract

**Status (27 Nov 2026):** the owner selected Supabase Vault. Hosted PostgreSQL 17.12 has 176 migrations through `20261127000013`; restricted web and worker logins connect with strict TLS. The registry contains captured identity candidates but no saved provider credentials or executable routes. `apps/worker/src/execution-vault-credential.ts` and `apps/worker/src/execution-send-permit.ts` are connected in the worker provider-dispatch source, but no end-to-end queue/provider runtime qualification has passed. Secret onboarding and release qualification remain open. The generic HTTP client adapter below is not the selected production path. The accepted architecture is recorded in [ADR-0002](../decisions/ADR-0002-supabase-vault-execution-credentials.md). Nothing here enables provider traffic.

**Lease cleanup update (27 Nov 2026):** the worker calls a bounded Vault credential-lease reaper every 30 seconds when model execution is enabled. Hosted migration `20261127000013_vault_credential_lease_reaper.sql` passed strict-TLS rollback qualification and was applied; hosted post-checks confirm owner `noitra_rpc_owner`, worker-only execution grant, and successful invocation through `noitra_worker_login`. The invocation expired 0 rows. The RPC expires at most 100 rows per call using `FOR UPDATE SKIP LOCKED` and returns only a count. This maintenance does not release the model execution gate.

## Generic HTTP broker adapter (not the selected production path)

`apps/worker/src/execution-credential-broker.ts` implements the credential port consumed by the one-send provider executor. Configure a broker root origin in trusted worker configuration and supply a workload-identity token callback whose audience is that origin. Production uses HTTPS. Plain HTTP is accepted only for an explicitly enabled loopback development broker. The client never accepts a broker URL from a request, follows redirects, sends browser credentials, or logs broker bodies or provider tokens.

The client calls these fixed endpoints:

| Method | Path | Body | Success |
| --- | --- | --- | --- |
| POST | `/v1/execution/credential-leases/resolve` | `ExecutionCredentialResolutionRequestV1` | `{ schemaVersion: 1, metadata: ExecutionCredentialLeaseMetadataV1, bearerToken }` |
| POST | `/v1/execution/credential-leases/release` | `{ schemaVersion: 1, leaseId, permitId }` | `{ schemaVersion: 1, leaseId, permitId, released: true }` |

Both requests use a short-lived `Authorization: Bearer <workload-identity-token>` and `Content-Type: application/json`. The response is capped at 32 KiB, parsed as strict JSON, and discarded from the normal control path after metadata and permit binding are checked. `bearerToken` is returned only to the active provider executor in memory. The executor releases it on completion, failure, timeout, or cancellation. A release acknowledgement failure is reported as uncertain; it is not hidden.

## Security boundary for the selected Vault resolver

Migration 70 implements a private routine for the separate `noitra_worker_login`; that login receives no direct grant on `vault.decrypted_secrets`. The security-definer owner receives the view and schema privileges. The worker must not use Supabase `service_role`. The routine re-reads the exact consumed permit and delegates current BYOK or managed-grant source checks to the existing source readers before resolving the secret reference. Migration 71 provides a worker-only issuer. Migrations 70–71 are hosted-applied and included in the verified ledger through migration 163; detailed hosted privilege introspection, dispatch behavior, and runtime races remain unqualified. The app-owned classifier receipt flows through route-search input, the persisted route decision and permit issuance, but trusted route-input construction and independent classifier authentication remain incomplete, so these routines cannot authorize production dispatch.

For BYOK, resolve only the owner-scoped credential handle and immutable effective route binding pinned by the admitted quote. The handle's `secret_ref` must be an opaque Vault UUID, never plaintext. For the managed pool, migration 70 provides an append-only Vault reference keyed by grant and epoch, and its operator binding routine checks the active grant, deployment provider, and Vault secret. These sources remain separate throughout storage, audit, rotation, billing, and revocation.

Return metadata bound to the exact `permitId`, `authorizationRef`, `credentialSourceKind`, `providerId`, `operation`, `credentialEpoch`, and `routeBindingDigest`. The resolver records only secret-free lease metadata. It returns the Vault plaintext once to the worker process in memory, no earlier than permit consumption and no later than the request deadline, with a maximum lifetime of five minutes. The worker rejects any mismatch before transport. Never return key identifiers or secret bytes in errors, telemetry, provider observations, or database rows. A repeated resolve call for a permit must deny; it must not make a previously returned secret retrievable again.

Release is idempotent for the exact `(leaseId, permitId)` pair. Migration 70 records released or expired lease state without secret bytes. The prior single-row database expiry command remains available; the bounded worker reaper is described above. End-to-end lost-response/revocation races remain unqualified.

## Remaining integration gates

- Qualify resolver behavior, role grants, and failure races against the hosted Supabase version before enabling production use; migrations 70–71 are already applied.
- Implement BYOK credential onboarding and ensure the browser never receives stored or retrieved provider credentials.
- Integrate permit issuance, resolver, release/expiry reaper, provider dispatch, private artifact ports, and settlement into the fenced worker queue.
- Validate trusted task classification and current source revocation/route authority before any production send.
- Add race, retry, crash, timeout, and secret-canary qualification. Do not grant application logins access to decrypted Vault rows or use a Supabase service-role key in the worker.
- [x] Implement an atomic permit issuer with current source checks. Migration 71 re-reads BYOK or managed-grant authority, checks exact attempt/route/class pins and all held node allocations, then writes an at-most-two-second permit and the `send_permitted`/`reserved` transition atomically. `issueExecutionSendPermitV1` parses the complete returned permit contract and does not retry. Local PostgreSQL 17 DDL and worker/web privilege checks passed. The worker adapter is not wired to the transport or queue; runtime race qualification remains open.
- Authenticate the task classification and current data policy at the source boundary. A digest supplied by the routing caller is not authority.
- Qualify revocation races, replay, lost acknowledgements, concurrent lease release, broker outage, endpoint denial, and secret-free observability against PostgreSQL and the chosen secret service.
- Keep the execution queue disabled until every gate above is complete.
