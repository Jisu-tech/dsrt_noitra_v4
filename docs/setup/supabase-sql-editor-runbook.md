# Supabase SQL Editor Runbook (Historical Migration Procedure)

> **Current hosted state (read-only strict-TLS audit, 1 Dec 2026):** Project `moikmkmowvizespxikas` runs PostgreSQL 17.12 and has 232 migration-ledger rows through `20261201000001`. The latest audit found two confirmed Auth users and one active owner workspace. There are 12 registered providers, 3,431 inventory candidates, and 477 OpenRouter route-fact candidates; none is an approved executable route. Owner model-identity reviews, saved credentials, account models, approved endpoints/capabilities/tariffs/policies, effective BYOK bindings, and pending execution jobs are all zero. The execution release gate is closed; the live local app reports the database and worker ready but model execution unavailable. No provider request or hosted write was made in this audit.

> **Auth URL configuration (read-only dashboard review, 1 Dec 2026):** Supabase currently has Site URL `http://localhost:3000` and one allowed redirect, `http://localhost:3000/auth/callback`. The active repository uses `APP_ORIGIN=http://localhost:3001`; signup redirects to `/auth/confirm` and recovery to `/auth/callback?flow=recovery`. The owner approved setting Site URL to `http://localhost:3001` and adding `http://localhost:3001/auth/confirm` plus `http://localhost:3001/auth/callback*`, while preserving the existing port-3000 redirect. The signed-in Dashboard window is currently minimized and unavailable to browser control; the Auth settings remain unchanged.

This file preserves historical SQL Editor recovery details and a review checklist for future schema work. Use the repository's guarded Supabase CLI workflow for deployments; never paste the migration chain into SQL Editor. Older snapshots and recovery notes below are historical and superseded by the current hosted state above.

**Target:** Supabase project `moikmkmowvizespxikas` on PostgreSQL 17.12. The latest strict-TLS audit (1 Dec 2026) found 232 hosted migration rows through `20261201000001_openrouter_chat_completions_execution_surface`. Do not rerun migrations or manually replay older migrations. Hosted has two confirmed Auth users and one active owner workspace, but no saved BYOK credentials or approved executable route records; no model route is runnable. The fixture seed was not applied.

## First account and workspace status

The web source has `/create-account` for email/password registration and a confirmation callback at `/auth/confirm`; password recovery returns through `/auth/callback?flow=recovery`. Hosted Supabase already has two confirmed users and an active owner workspace, so the workspace owner should use the existing account instead of creating a duplicate or bootstrapping another workspace. If the owner does not know the password, use **Forgot your password?** on `/sign-in` after the approved redirect update is applied. Until then, the dashboard allowlist still targets port 3000 while the running app is on port 3001, so confirmation and recovery links may not return to the app. Do not paste passwords, service keys, or database credentials into chat.

An active owner workspace already exists in the hosted project. The first-workspace RPC is fixture-scoped and does not enable BYOK model calls, War, provider routing, or production budget. Do not use workspace bootstrap to bypass the missing model-identity review, provider key, or route authority.

## Hosted migration boundary

The verified hosted ledger contains 232 migrations through `20261201000001_openrouter_chat_completions_execution_surface`. No migration is pending. Do not rerun any migration. New changes should be authored as forward migrations, replayed locally, reviewed, rollback-qualified against PostgreSQL 17, and baseline-checked before guarded hosted application. A migration filename check alone is not SQL or runtime qualification.

## Before running SQL

- Run a read-only inventory against the exact project and compare the result with the current repository migration files.
- Check `show server_version;`; the expected major version is PostgreSQL 17.
- Apply only migrations whose exact SQL has been qualified against a clean PostgreSQL 17/Supabase schema and reviewed for grants, RLS, triggers, concurrency, and runtime behavior.
- Preserve timestamp order and execute an approved migration separately. Stop at the first error; do not rerun it or continue until the database state is understood.
- Do not paste secrets or service-role keys into SQL. Buckets and credentials use their documented operator paths.

## Historical migration-6 recovery notes — superseded

The old SQL Editor recovery instructions were written when migration 6 had failed on missing Storage buckets. That state is superseded. **Do not rerun migration 6 or manually replay any migration.** The following old object inventory is retained as historical reference only; it is not a recovery step. The fixture-only seed was intentionally excluded. The hosted workspace has since been created, and current route-release requirements are recorded above.

```sql
with expected(object_type, object_name, introduced_in) as (values
  ('role','noitra_rpc_owner','migration 1/5'), ('role','noitra_web','migration 1/5'), ('role','noitra_worker','migration 1/5'),
  ('table','storage.objects','Supabase platform'), ('table','storage.buckets','Supabase platform'),
  ('table','public.workspaces','migration 1'), ('table','public.runs','migration 3'),
  ('table','public.jobs','migration 4'), ('table','public.run_lanes','migration 3'),
  ('table','public.reservations','migration 3'),
  ('table','private.attachments','migration 6'), ('table','private.upload_attempts','migration 6'),
  ('table','private.artifact_versions','migration 7'), ('table','private.representations','migration 7'),
  ('table','private.quote_input_refs','migration 8'), ('table','private.run_input_refs','migration 8'),
  ('table','private.intake_policy_limits','migration 9'), ('table','private.intake_quota_counters','migration 9'),
  ('table','private.intake_quota_reservations','migration 9'), ('table','private.intake_create_requests','migration 9'),
  ('table','private.intake_create_rate_buckets','migration 9'), ('table','private.intake_jobs','migration 9'),
  ('table','private.intake_job_events','migration 9'), ('table','private.intake_storage_deletions','migration 9'),
  ('table','private.intake_recovery_events','migration 13'),
  ('function','private.create_work_quote(uuid,uuid,jsonb,text,text)','migration 5'),
  ('function','private.get_run(uuid,uuid,uuid)','migration 5'),
  ('function','private.create_intake_attachment(uuid,uuid,text,text,text,text,bigint,text)','migration 9'),
  ('function','private.begin_intake_upload(uuid,uuid,uuid,text,uuid,bigint)','migration 11'),
  ('function','private.renew_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint)','migration 11'),
  ('function','private.prepare_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text)','migration 11'),
  ('function','private.commit_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text)','migration 11'),
  ('function','private.claim_prepared_intake_upload(uuid)','migration 12'),
  ('function','private.fail_intake_upload_recovery(uuid,uuid,uuid,uuid,uuid,bigint,text,boolean)','migration 13'),
  ('function','private.claim_intake_storage_deletion(uuid)','migration 14'),
  ('function','private.renew_intake_storage_deletion(uuid,uuid,uuid,bigint)','migration 14'),
  ('function','private.complete_intake_storage_deletion(uuid,uuid,uuid,bigint)','migration 14'),
  ('function','private.fail_intake_storage_deletion(uuid,uuid,uuid,bigint,text)','migration 14'),
  ('function','private.claim_fixture_job(uuid,integer)','migration 5; replaced in 17/41/43'),
  ('function','private.complete_fixture_job(uuid,uuid,uuid,uuid,bigint)','migration 5')
)
select current_user as editor_role, e.introduced_in, e.object_type, e.object_name,
  case e.object_type
    when 'role' then to_regrole(e.object_name) is not null
    when 'table' then to_regclass(e.object_name) is not null
    when 'function' then to_regprocedure(e.object_name) is not null
    else false
  end as present
from expected e
order by e.introduced_in, e.object_type, e.object_name;

select id, name, public, file_size_limit
from storage.buckets
where id in ('noitra-input-originals','noitra-input-derived')
order by id;

select policyname, permissive, roles, cmd, qual, with_check
from pg_catalog.pg_policies
where schemaname='storage' and tablename='objects'
order by policyname;
```

If any later migration fails, stop and share its filename and full first error. Do not infer that later files are safe to rerun from object presence. The migration fails closed if it finds any permissive Storage policy for `public`, `anon`, or `authenticated`; review the complete policy inventory before proceeding.

## Supabase SQL Editor role ownership requirement

The Dashboard SQL Editor executes as `postgres`, but hosted Supabase does not give `postgres` superuser access. Migration 5 creates `noitra_rpc_owner` and grants that role to `postgres` with `SET` enabled and privilege inheritance disabled. This is required for its later `ALTER FUNCTION ... OWNER TO noitra_rpc_owner` statements; it does not give `postgres` the routine owner's table privileges by inheritance. The role remains `NOLOGIN` and keeps only its explicit grants and `BYPASSRLS` attribute.

If an earlier run failed with `must be able to SET ROLE "noitra_rpc_owner"`, do not assume later migrations applied cleanly. First run this read-only inventory and share the complete result:

```sql
select
  current_user as editor_role,
  to_regclass('public.workspaces') is not null as identity_migration_present,
  to_regclass('public.policy_revisions') is not null as catalog_migration_present,
  to_regclass('public.runs') is not null as admission_migration_present,
  to_regclass('public.jobs') is not null as jobs_migration_present,
  to_regprocedure('private.create_work_quote(uuid,uuid,jsonb,text,text)') is not null as commands_migration_present,
  to_regclass('private.attachments') is not null as intake_artifacts_present,
  to_regclass('private.intake_storage_deletions') is not null as intake_workers_present,
  exists(select 1 from pg_catalog.pg_roles where rolname='noitra_rpc_owner') as rpc_owner_role_present,
  exists(select 1 from pg_catalog.pg_roles where rolname='noitra_web') as web_role_present,
  exists(select 1 from pg_catalog.pg_roles where rolname='noitra_worker') as worker_role_present;
```

This historical inventory is diagnostic only. The current status above is based on the live CLI ledger and catalog audit. Do not rerun an applied migration or infer completion from object presence alone.

### Historical inventory (20 November 2026; superseded)

Earlier inventories are historical and were contradicted by the live direct-database inventory, which found no application objects or migration history before the current CLI push. The current ledger has 74 applied versions. Use that live ledger and the current status above.

## Canonical order for the 14 foundation files (not yet safe to rerun in the current project)

The list records the intended order for a clean, qualified setup. It is not an instruction to rerun these files against the owner's current project. The current project has had partial attempts; wait for a fresh inventory and a reviewed recovery plan before applying any file.

1. [20261120000001_identity.sql](../../supabase/migrations/20261120000001_identity.sql)
2. [20261120000002_catalog_and_budget.sql](../../supabase/migrations/20261120000002_catalog_and_budget.sql)
3. [20261120000003_admission.sql](../../supabase/migrations/20261120000003_admission.sql)
4. [20261120000004_jobs_and_replay.sql](../../supabase/migrations/20261120000004_jobs_and_replay.sql)
5. [20261120000005_commands.sql](../../supabase/migrations/20261120000005_commands.sql) (includes the Supabase `postgres` role membership required to transfer routine ownership)
6. [20261120000006_intake_artifacts.sql](../../supabase/migrations/20261120000006_intake_artifacts.sql)
7. [20261120000007_intake_representations.sql](../../supabase/migrations/20261120000007_intake_representations.sql)
8. [20261120000008_intake_bindings.sql](../../supabase/migrations/20261120000008_intake_bindings.sql)
9. [20261120000009_intake_process.sql](../../supabase/migrations/20261120000009_intake_process.sql)
10. [20261120000010_access_lock_privileges.sql](../../supabase/migrations/20261120000010_access_lock_privileges.sql)
11. [20261120000011_intake_upload_commands.sql](../../supabase/migrations/20261120000011_intake_upload_commands.sql)
12. [20261120000012_intake_upload_recovery.sql](../../supabase/migrations/20261120000012_intake_upload_recovery.sql)
13. [20261120000013_intake_upload_recovery_failures.sql](../../supabase/migrations/20261120000013_intake_upload_recovery_failures.sql)
14. [20261120000014_intake_storage_deletion_worker.sql](../../supabase/migrations/20261120000014_intake_storage_deletion_worker.sql)

## Continuation order for migrations 15–113

After the migration-6 recovery inventory is reviewed, complete migrations 7–14 in order. Run `supabase/seed.sql` once after migration 14. Then continue with this list without skipping files:

```text
20261120000015_0010_assessment_policies.sql
20261120000016_0011_assessment_stage.sql
20261120000017_0012_assessment_integration.sql
20261120000018_0013_context_sources.sql
20261120000019_0014_history_and_memory.sql
20261120000020_0015_context_packs.sql
20261120000021_0016_context_commands.sql
20261120000022_0017_planning_catalog.sql
20261120000023_0018_planning_results.sql
20261120000024_0019_planning_commands.sql
20261120000025_0020_registry_observations.sql
20261120000026_0021_registry_revisions.sql
20261120000027_0022_registry_access.sql
20261120000028_0023_registry_publication.sql
20261120000029_0024_routing_policy.sql
20261120000030_0025_route_bindings.sql
20261120000031_0026_hold_allocations.sql
20261120000032_run_history_reader.sql
20261120000033_routing_job_dispatch.sql
20261121000034_intake_scan_processing.sql
20261121000035_0027_routing_commands.sql
20261121000036_assessment_input_reader.sql
20261121000037_sealed_text_admission.sql
20261121000038_assessment_claim_contract.sql
20261121000039_assessment_failure_settlement.sql
20261121000040_assessment_retry_reaper.sql
20261121000041_fixture_claim_bigint_text.sql
20261121000042_fixture_run_cancellation.sql
20261121000043_fixture_retry_reaper.sql
20261121000044_context_retry_reaper.sql
20261121000045_intake_storage_deletion_exhaustion.sql
20261121000046_route_decision_persistence.sql
20261121000047_route_binding_allocation_command.sql
20261121000048_route_cost_model_shape.sql
20261121000049_tariff_charge_rule_sets.sql
20261121000050_quote_route_authority_reader.sql
20261121000051_context_fragment_read.sql
20261121000052_context_job_preparation.sql
20261121000053_context_index_publish.sql
20261121000054_byok_effective_route_bindings.sql
20261121000055_persisted_run_event_timestamps.sql
20261121000056_execution_attempt_records.sql
20261121000057_evaluation_assessment_records.sql
20261122000058_work_quote_route_authority.sql
20261122000059_routing_quote_authority_reader.sql
20261122000100_persisted_stage_start_events.sql
20261122000101_authoritative_run_event_sequences.sql
20261122000102_evaluation_verifier_authority.sql
20261123000001_evaluation_gate_policy_authority.sql
20261123000002_execution_node_queue.sql
20261123000003_execution_attempt_preparation.sql
20261123000004_execution_byok_authority_reader.sql
20261123000005_execution_managed_grant_authority_reader.sql
20261123000006_execution_data_class_binding.sql
20261123000007_atomic_execution_send_permit_consumption.sql
20261123000008_vault_execution_credential_leases.sql
20261123000009_execution_send_permit_issuance.sql
20261123000010_routing_task_evidence_reader.sql
20261123000011_private_rpc_grant_hardening.sql
20261123000012_route_data_policy_digest_projection.sql
20261123000013_execution_provider_endpoint_source.sql
20261123000014_execution_attempt_finish.sql
20261123000015_execution_attempt_observations.sql
20261123000016_execution_send_permit_endpoint_binding.sql
20261123000017_routing_catalog_source_reader.sql
20261123000018_byok_vault_credential_management.sql
20261123000019_byok_data_permission_source.sql
20261123000020_execution_provider_usage_source.sql
20261123000021_execution_token_fit_calibration_samples.sql
20261123000022_execution_token_fit_calibration_policy_source.sql
20261123000023_execution_token_fit_proof_v2_gate.sql
20261123000024_calibrated_route_selection_v2.sql
20261123000025_calibrated_route_send_permit_gate_v2.sql
20261123000026_routing_token_fit_calibration_source_v2.sql
20261123000027_route_tariff_freshness_evidence_v2.sql
20261123000028_routing_job_lease_renewal.sql
20261123000029_routing_job_terminal_failure.sql
20261123000030_routing_reaper_closes_exhausted_jobs.sql
20261123000031_execution_task_evidence_reader.sql
20261123000032_execution_calibrated_route_source_v2.sql
20261123000033_execution_model_identity_source.sql
20261123000034_execution_next_attempt_ordinal.sql
20261123000035_empirical_execution_count_method.sql
20261123000036_execution_node_terminal_outcome.sql
20261123000037_execution_progress_projection.sql
20261123000038_evaluated_result_publication.sql
20261123000039_execution_tariff_source_v2.sql
20261123000040_execution_usage_cost_estimate.sql
20261123000041_execution_output_schema_source.sql
20261123000042_evaluation_deliverable_source_reader.sql
20261123000043_evaluation_deliverable_disposition_persistence.sql
20261123000044_run_snapshot_evaluation_dispositions.sql
20261123000045_execution_node_artifacts.sql
20261123000046_execution_local_operation_source.sql
20261123000047_execution_model_claim_gate.sql
20261123000048_execution_request_prepared_event.sql
20261123000049_execution_lease_recovery_closes_run.sql
20261123000050_execution_lane_cancellation_handshake.sql
20261123000051_live_work_admission.sql
20261123000052_local_execution_failure_outcome.sql
20261123000053_provider_billing_import_store.sql
20261123000054_provider_billing_vault_credentials.sql
20261123000055_provider_billing_import_jobs.sql
20261124000001_evaluation_bounded_count_policy.sql
20261124000002_evaluation_predicate_config_authority.sql
```

## Registering deterministic predicate configurations

Migration `20261124000002_evaluation_predicate_config_authority.sql` stores supported predicate configurations as append-only records keyed by the canonical JSON SHA-256 pinned in each gate policy. Register each configuration before publishing a gate policy that references it. The publisher supports `exact_equality`, `coverage_set`, `calculation_interval`, and `bounded_count`; unsupported predicate families remain unavailable to the deterministic worker.

Save the approved config JSON as a local file outside the repository. In PowerShell, load `SUPABASE_DB_URL` and `SUPABASE_PROJECT_REF` from the ignored `.env`, set `NOITRA_HOSTED_PROJECT_REF` to the same project ref, set `NOITRA_EVALUATION_PREDICATE_CONFIG_FILE` to the config path, set `NOITRA_EVALUATION_CONFIG_ACTOR_ID` to the authorized operator's confirmed Auth UUID, and set `NOITRA_EVALUATION_CONFIG_REASON` to an uppercase audit reason such as `POLICY_SETUP`. Preview the canonical digest first:

```powershell
node --env-file-if-exists=.env scripts/publish-evaluation-predicate-config.mjs --preview
```

After reviewing the project ref, config kind, revision, and digest, set `NOITRA_EVALUATION_CONFIG_CONFIRM` to `PUBLISH_EVALUATION_PREDICATE_CONFIG:<project-ref>:<digest>` exactly, then run the same command without `--preview`. The script requires a PostgreSQL 17 admin connection, calls the restricted registry-operator RPC, prints only the digest and publication receipt, and never prints the database URL or config body. Do not register or publish configs until migrations 1–131 have passed the required clean PostgreSQL and security qualification.

## Verify required objects exist (after an approved recovery sequence completes)

After all 14 files complete, run this read-only query in SQL Editor:

```sql
select
  to_regclass('public.workspaces') is not null as workspaces_ready,
  to_regclass('public.runs') is not null as runs_ready,
  to_regclass('private.attachments') is not null as attachments_ready,
  to_regclass('private.upload_attempts') is not null as upload_attempts_ready,
  to_regclass('private.artifact_versions') is not null as artifact_versions_ready,
  to_regclass('private.representations') is not null as representations_ready,
  to_regclass('private.quote_input_refs') is not null as quote_bindings_ready,
  to_regclass('private.run_input_refs') is not null as run_bindings_ready,
  to_regclass('private.intake_policy_limits') is not null as intake_limits_ready,
  to_regclass('private.intake_quota_counters') is not null as intake_quota_counters_ready,
  to_regclass('private.intake_quota_reservations') is not null as intake_quota_reservations_ready,
  to_regclass('private.intake_jobs') is not null as intake_jobs_ready,
  to_regclass('private.intake_storage_deletions') is not null as deletion_queue_ready,
  to_regprocedure('private.create_intake_attachment(uuid,uuid,text,text,text,text,bigint,text)') is not null as intake_create_ready,
  to_regprocedure('private.get_run(uuid,uuid,uuid)') is not null as run_read_ready,
  to_regprocedure('private.claim_fixture_job(uuid,integer)') is not null as fixture_claim_ready,
  to_regprocedure('private.complete_fixture_job(uuid,uuid,uuid,uuid,bigint)') is not null as fixture_completion_ready,
  to_regprocedure('private.claim_prepared_intake_upload(uuid)') is not null as upload_recovery_ready,
  to_regprocedure('private.claim_intake_storage_deletion(uuid)') is not null as deletion_worker_ready;
```

Every result should be `true`. This confirms object presence only; it does not validate grants, RLS, Storage behavior, transactional races, or worker recovery.

## Migration history note

Executing SQL in the Dashboard does not by itself register these versions as CLI-applied migrations. Supabase's CLI maintains and compares migration history in `supabase_migrations.schema_migrations`; before later using CLI deployment, reconcile the manual application with that history. See the [Supabase migration list documentation](https://supabase.com/docs/reference/cli/supabase-migration-list).

**Local DDL evidence (25 Nov 2026):** All 131 migrations replayed on an isolated PostgreSQL 17/Supabase stack with the four configured private buckets provisioned through the local Storage API. The hosted CLI push then applied the 57 migrations missing from its former 1–74 ledger. This proves clean migration replay and successful hosted application; it does not verify permit race/crash behavior, worker execution, provider sends, or economics.

**Vault execution credential path:** migrations 13–19 and the later execution authorization migrations are applied to hosted and passed clean PostgreSQL 17 replay. The worker/web versus RPC-owner view privileges are scoped; worker logins receive only resolve/release RPC execution. The RPC rechecks the exact consumed permit and current BYOK or managed-grant source reader before returning plaintext with a secret-free lease receipt. This schema alone does not enable the execution queue or provider traffic; the worker model profile remains disabled pending the end-to-end release gates.

**Execution candidate Storage prerequisite:** before enabling model execution, create a third bucket through the Supabase Dashboard or Storage API: `noitra-execution-candidates`, private, with a 2 MiB (2,097,152 byte) file limit and no browser access policy. `stageExecutionCandidateObjectV1` verifies the exact request proof, candidate manifest, content digest, and stored bytes before returning a private object reference. It does not commit attempt state; a fenced manifest-persistence RPC, orphan cleanup, and independent evaluation read remain required before this path can be connected to the dispatcher. Do not create or modify buckets through SQL against Supabase-managed Storage tables.

**Hosted project status (25 Nov 2026):** CLI applied migrations 1–131 in timestamp order. The fixture-only seed was not applied. The project has two Auth users, zero workspaces, zero policy revisions, and four application DB logins/roles governed by the migrations; web and worker Session Pooler connections were verified with strict TLS. Three configured private buckets are present; `noitra-billing-source` still needs Storage API provisioning. Migrations 53–55 define billing source persistence, Vault credential access, and the authorized import queue; this schema does not enable billing imports. Do not enable import processing until the bucket, active Vault credential, settlement, and source-to-ledger controls are ready.

**Provider billing import operator command:** `pnpm db:enqueue-provider-billing-import` is a confirmation-gated operator helper. It does not create migrations, credentials, or buckets. Do not run it until migrations 53–55 are applied, the private `noitra-billing-source` bucket has been provisioned with its configured 8 MiB limit, an active provider credential has been bound through the Vault operator flow, and the billing import/reconciliation release gate is approved. The command checks its connection is the confirmed project admin connection, verifies required RPCs and bucket, validates provider/account/UTC-day scope, and prints only the import ID/state. It never accepts a provider API key.

To use it later from PowerShell, first keep the `.env` file's `SUPABASE_DB_URL` and `SUPABASE_PROJECT_REF` configured. Set the request values only in the current shell; use a new UUID for `NOITRA_BILLING_IMPORT_ID`, use the provider's exact billing account/workspace reference, and use an exclusive UTC midnight end date. Then set `NOITRA_BILLING_IMPORT_TARGET_REF` to the same project ref and `NOITRA_BILLING_IMPORT_CONFIRM` to `ENQUEUE_PROVIDER_BILLING_IMPORT:<project-ref>:<import-id>` exactly before running the command. Set `NOITRA_BILLING_PROVIDER` to `openai` or `anthropic`; the corresponding source is selected explicitly as `openai_admin_costs_api` or `anthropic_usage_cost_analytics_api`. Set `NOITRA_BILLING_MAX_ATTEMPTS` to an integer from 1 to 10. Clear those `NOITRA_BILLING_IMPORT_*` shell variables when finished. Before running it, verify the current live billing-import profile, operator authorization, and source bucket; migration application alone does not qualify billing-import runtime behavior.

Migration 33 creates a routing queue and claim RPC; durable route decision persistence, authorized binding, actual resource allocation, gate advancement, and provider dispatch remain incomplete. Migration 34 adds a fenced scan-receipt path; migrations 36–40 add an opt-in assessment path and bounded failure recovery; migration 41 preserves exact fixture lease fences through JSON; migrations 42–43 add fixture cancellation and bounded retries. These migrations are in the hosted-applied 1–74 chain, but DDL application is not end-to-end PostgreSQL/runtime qualification of these worker/API behaviors.

The current schema contains the live dispatch path, but hosted application is not equivalent to clean-stack semantic or worker/runtime qualification. The hosted registry has zero saved BYOK credentials, model identities, deployments, approved endpoints, active capabilities, tariffs, route controls, credential entitlements, effective BYOK bindings, or approved policies, so no provider route is runnable. Work BYOK remains disabled pending approved route data, provider success/fault qualification, usage reconciliation, settlement, browser verification, independent quality qualification, and runtime/security review. Do not connect customer traffic until the remaining build and qualification gates pass.





