# Evaluation verifier database identity

The verifier signing key is stored in Supabase Vault and is resolved through a dedicated database capability. Do not configure the general model worker to read this secret. The verifier login is separate from the web, worker, and registry-publisher logins. The `apps/verifier` workspace package owns the signing and persistence code and accepts only a `noitra_verifier_login` database URL.

## Apply and provision

Apply the complete ordered migration chain through `20261204000004_evaluation_verifier_job_operator_recovery.sql` using the repository's guarded migration workflow. This source head includes the private verifier queue, candidate and policy readers, Vault resolver, fenced signing/persistence, durable worker bootstrap, bounded retries, and audited operator recovery. It is **not PostgreSQL-qualified**: the current migration chain must be applied and exercised against the isolated qualification database before enabling model execution or treating this process as a production service.

As the project database administrator, create a unique verifier login password and run:

```sql
create role noitra_verifier_login
  login inherit password '<GENERATED_VERIFIER_DATABASE_PASSWORD>';

grant noitra_verifier to noitra_verifier_login with inherit true, set false;
```

If the login already exists, inspect it and its memberships before changing anything. Do not reuse the web or worker database password. Put the dedicated URL and CA path in ignored `.env.verifier`, using [.env.verifier.example](../../.env.verifier.example) as the template. Never put it in `.env`, `.env.worker`, browser settings, or a `NEXT_PUBLIC_*` variable. After provisioning the login and applying the verifier migrations, `pnpm --filter @noitra/verifier check-identity` verifies the effective SQL grants without reading or displaying credentials.

## Vault key handling

The private Ed25519 PKCS#8 key must be generated and stored directly in Supabase Vault with the exact name returned by `evaluationVerifierVaultSecretNameV1(verifierRevision, keyId)` in `apps/verifier/src/evaluation-verifier-vault.ts`. Bind its opaque Vault UUID using the registry-operator login:

```sql
select private.bind_evaluation_verifier_vault_secret(
  '<VERIFIER_REVISION>', '<KEY_ID>', '<VAULT_SECRET_UUID>',
  '<OPERATOR_USER_UUID>', 'KEY_ENROLLMENT'
);
```

The SQL arguments contain only identity metadata and the opaque Vault UUID; private key bytes must never be pasted into SQL, chat, source control, or application metadata. Revoking the public key also removes its Vault secret in the same transaction.

The resolver returns a private key only when the login belongs to `noitra_verifier`, exactly one current unrevoked key and matching Vault binding exist for the revision, and the stored secret has the expected PKCS#8 Ed25519 encoding. Each resolution creates an append-only audit event. Key publication/revocation remains controlled by the existing registry-operator commands.

## Permission check

Run this after creating the login. The verifier should have the narrow function access shown; it should have no direct Vault view, app-table, or capability-role switching access. The general worker must not execute signed-evaluation persistence.

```sql
select
  has_function_privilege('noitra_verifier_login', 'private.resolve_evaluation_verifier_secret(text)', 'execute') as verifier_can_resolve_key,
  has_function_privilege('noitra_verifier_login', 'private.read_evaluation_verifier_key(text,text)', 'execute') as verifier_can_read_public_key,
  has_function_privilege('noitra_verifier_login', 'private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])', 'execute') as verifier_can_persist_signed_result,
  has_function_privilege('noitra_worker_login', 'private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])', 'execute') as worker_can_persist_signed_result,
  has_table_privilege('noitra_verifier_login', 'vault.decrypted_secrets', 'select') as verifier_can_read_vault_directly,
  pg_has_role('noitra_verifier_login', 'noitra_verifier', 'SET') as verifier_can_set_capability_role;
```

Expected values are `true, true, true, false, false, false`. These ACL checks do not qualify the verifier process, its candidate authorization, key custody, or release decisions.

## Verifier process

The worker source now queues a verifier bootstrap job after an eligible settled Noitra candidate. A separately deployed verifier polls that queue, reloads the authorized candidate and policy, evaluates supported deterministic gates, and signs/persists through its dedicated lease-fenced database authority. After `.env.verifier` is complete, the full migrations are applied and PostgreSQL-qualified, and Vault keys and policy bindings are enrolled, start it separately with `pnpm start:verifier`. The process checks its dedicated database identity and startup transport configuration before polling. Keep it in its own restricted process; do not copy the verifier database URL or signing key into `.env` or `.env.worker`.

## Terminal verifier-job recovery

When a verifier job reaches its terminal retry limit, a registry operator can inspect the queue and retry an item after correcting its underlying issue. Each retry requires the current failure code, an allowlisted reason, and a ticket or incident reference. The database writes an immutable recovery event, allows at most three operator recoveries per job, and returns the item to the queue. The same workflow applies to bootstrap outbox dead letters.

Provision the restricted registry-operator login first; keep its URL and CA in ignored `.env.operator`. List terminal verifier jobs or bootstrap items:

```text
pnpm db:evaluation-verifier-recovery list verifier
pnpm db:evaluation-verifier-recovery list bootstrap
```

Retry only after investigating the failure and fixing its cause. Replace the example values with the exact job ID and failure code returned by the list command, select the matching reason category, and provide an incident or ticket reference:

```text
pnpm db:evaluation-verifier-recovery retry verifier <JOB_UUID> <EXPECTED_FAILURE_CODE> SOURCE_CORRECTED <TICKET_REFERENCE>
```

The command accepts no free-form reason text, prints no credentials, and uses strict database TLS. It changes only a terminal verifier queue record; it does not dispatch a model request or grant publication authority. Migration application, RPC behavior, operator ACLs, and recovery acceptance remain unqualified until tested on PostgreSQL.

The verifier service is not yet an end-to-end product capability. No hosted or container runtime acceptance has been performed, and a genuine provider run, signed evaluation completion, and user-facing publication path remain open. Keep signing, release, and model-execution gates closed until those paths and their recovery behavior are integrated and qualified.
