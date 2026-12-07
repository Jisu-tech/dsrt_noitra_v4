-- N4-07 route decisions and immutable binding records.
-- Authored proposal only; do not apply until the full migration chain is qualified.

create table public.route_decisions (
  workspace_id uuid not null,
  route_decision_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  plan_decision_id uuid,
  plan_candidate_id uuid,
  mode text not null check (mode in ('work', 'war_soul', 'war_noitra')),
  lane_kind text not null check (lane_kind in ('raw', 'soul', 'noitra')),
  plan_digest text check (plan_digest ~ '^[0-9a-f]{64}$'),
  baseline_contract_digest text check (baseline_contract_digest ~ '^[0-9a-f]{64}$'),
  policy_revision_id uuid not null,
  catalog_snapshot_id uuid not null references public.catalog_snapshots(id) on delete restrict,
  cost_model_revision_id uuid not null,
  decision_kind text not null check (decision_kind in ('search', 'baseline')),
  status text not null check (status in ('selected', 'selected_approximate', 'blocked')),
  selection_basis text not null check (selection_basis in ('expected', 'upper_bound', 'pinned_baseline', 'none')),
  reason_codes text[] not null default '{}',
  decision_input jsonb not null check (jsonb_typeof(decision_input) = 'object'
    and octet_length(convert_to(decision_input::text, 'UTF8')) <= 131072),
  decision_body jsonb not null check (jsonb_typeof(decision_body) = 'object'
    and octet_length(convert_to(decision_body::text, 'UTF8')) <= 65536),
  canonical_input bytea not null check (octet_length(canonical_input) between 1 and 131072),
  canonical_decision bytea not null check (octet_length(canonical_decision) between 1 and 65536),
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  decision_digest text not null check (decision_digest ~ '^[0-9a-f]{64}$'),
  route_decision_digest text not null check (route_decision_digest ~ '^[0-9a-f]{64}$'),
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, route_decision_id),
  unique (workspace_id, run_id, lane_id, stage_generation, route_decision_id),
  unique (workspace_id, run_id, lane_id, stage_generation, lease_fence),
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  foreign key (policy_revision_id, catalog_snapshot_id)
    references public.routing_policy_profiles(policy_revision_id, catalog_snapshot_id) on delete restrict,
  foreign key (cost_model_revision_id, catalog_snapshot_id)
    references public.routing_cost_model_revisions(cost_model_revision_id, catalog_snapshot_id) on delete restrict,
  foreign key (workspace_id, plan_decision_id, plan_candidate_id)
    references private.plan_candidates(workspace_id, decision_id, candidate_id) on delete restrict,
  check ((plan_decision_id is null) = (plan_candidate_id is null)),
  check (
    (decision_kind = 'search' and mode = 'work' and lane_kind = 'noitra' and plan_digest is not null and baseline_contract_digest is null
      and plan_decision_id is not null)
    or (decision_kind = 'baseline' and mode in ('war_soul', 'war_noitra') and lane_kind = 'raw' and plan_digest is null
      and baseline_contract_digest is not null and plan_decision_id is null)
    or (decision_kind = 'search' and mode = 'war_soul' and lane_kind = 'soul' and plan_digest is not null and baseline_contract_digest is null
      and plan_decision_id is not null)
    or (decision_kind = 'search' and mode = 'war_noitra' and lane_kind = 'noitra' and plan_digest is not null and baseline_contract_digest is null
      and plan_decision_id is not null)
  ),
  check ((status in ('selected', 'selected_approximate') and selection_basis in ('expected', 'upper_bound', 'pinned_baseline'))
      or (status = 'blocked' and selection_basis = 'none')),
  check (cardinality(reason_codes) <= 16 and array_position(reason_codes, null) is null),
  check ((decision_kind = 'search' and (
      (status = 'selected' and decision_body->>'status' is not distinct from 'selected')
      or (status = 'selected_approximate' and decision_body->>'status' is not distinct from 'selected_approximate')
      or (status = 'blocked' and decision_body->>'status' is not distinct from 'blocked')))
    or (decision_kind = 'baseline' and (
      (status = 'selected' and decision_body->>'status' is not distinct from 'selected')
      or (status = 'blocked' and decision_body->>'status' is not distinct from 'blocked')))),
  check (decision_body->>'digest' is not distinct from route_decision_digest),
  check (convert_from(canonical_input, 'UTF8')::jsonb = decision_input),
  check (convert_from(canonical_decision, 'UTF8')::jsonb = decision_body),
  check (encode(extensions.digest(canonical_input, 'sha256'), 'hex') = input_digest),
  check (encode(extensions.digest(canonical_decision, 'sha256'), 'hex') = decision_digest)
);
create index route_decisions_run_history
  on public.route_decisions(workspace_id, run_id, lane_id, stage_generation, created_at, route_decision_id);

create table public.route_candidate_diagnostics (
  workspace_id uuid not null,
  route_decision_id uuid not null,
  diagnostic_ordinal smallint not null check (diagnostic_ordinal between 0 and 255),
  candidate_ref text not null check (length(candidate_ref) between 1 and 192),
  reason_catalog_revision text not null,
  reason_code text not null,
  diagnostic jsonb not null check (jsonb_typeof(diagnostic) = 'object'
    and octet_length(convert_to(diagnostic::text, 'UTF8')) <= 4096),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, route_decision_id, diagnostic_ordinal),
  foreign key (workspace_id, route_decision_id)
    references public.route_decisions(workspace_id, route_decision_id) on delete restrict,
  foreign key (reason_catalog_revision, reason_code)
    references public.routing_reason_catalog(catalog_revision, reason_code) on delete restrict
);

create table public.route_bindings (
  workspace_id uuid not null,
  route_binding_id uuid not null default gen_random_uuid(),
  route_decision_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  binding_digest text not null check (binding_digest ~ '^[0-9a-f]{64}$'),
  binding_body jsonb not null check (jsonb_typeof(binding_body) = 'object'
    and octet_length(convert_to(binding_body::text, 'UTF8')) <= 65536),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 65536),
  predecessor_binding_digest text check (predecessor_binding_digest ~ '^[0-9a-f]{64}$'),
  route_decision_digest text not null check (route_decision_digest ~ '^[0-9a-f]{64}$'),
  allocation_set_digest text not null check (allocation_set_digest ~ '^[0-9a-f]{64}$'),
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, route_binding_id),
  unique (workspace_id, run_id, lane_id, stage_generation),
  unique (workspace_id, route_binding_id, run_id, lane_id, stage_generation),
  foreign key (workspace_id, run_id, lane_id, stage_generation, route_decision_id)
    references public.route_decisions(workspace_id, run_id, lane_id, stage_generation, route_decision_id) on delete restrict,
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  check (binding_body->>'schemaVersion' is not distinct from '1'),
  check (not (binding_body ? 'digest')),
  check (binding_body->>'routeDecisionDigest' is not distinct from route_decision_digest),
  check (binding_body->>'allocationSetDigest' is not distinct from allocation_set_digest),
  check (convert_from(canonical_body, 'UTF8')::jsonb = binding_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = binding_digest)
);
create index route_bindings_run_history
  on public.route_bindings(workspace_id, run_id, lane_id, stage_generation, created_at, route_binding_id);

create table public.route_bound_nodes (
  workspace_id uuid not null,
  route_binding_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null,
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  node_ordinal smallint not null check (node_ordinal between 0 and 15),
  execution_kind text not null check (execution_kind in ('model', 'local')),
  route_option_id text not null check (length(route_option_id) between 1 and 128),
  route_revision text not null check (length(route_revision) between 1 and 128),
  deployment_revision_id uuid references public.deployment_revisions(id) on delete restrict,
  capability_revision_id uuid references public.registry_capability_revisions(id) on delete restrict,
  tariff_revision_id uuid references public.tariff_revisions(id) on delete restrict,
  route_control_epoch bigint check (route_control_epoch is null or route_control_epoch > 0),
  credential_source_kind text check (credential_source_kind is null or credential_source_kind in ('byok_entitlement','managed_pool_grant')),
  -- Opaque authorization reference; its explicit kind prevents a BYOK entitlement
  -- from being interpreted as a managed-pool grant (or vice versa).
  grant_ref uuid,
  credential_epoch bigint check (credential_epoch is null or credential_epoch >= 0),
  local_adapter_proof_ref text check (local_adapter_proof_ref is null or length(local_adapter_proof_ref) between 1 and 128),
  local_control_epoch bigint check (local_control_epoch is null or local_control_epoch > 0),
  attempt_max smallint not null check (attempt_max between 1 and 100),
  input_upper text check (input_upper ~ '^(0|[1-9][0-9]{0,23})$'),
  output_upper text check (output_upper ~ '^(0|[1-9][0-9]{0,23})$'),
  deadline_at timestamptz not null,
  bound_node jsonb not null check (jsonb_typeof(bound_node) = 'object'
    and octet_length(convert_to(bound_node::text, 'UTF8')) <= 8192),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, route_binding_id, node_id),
  unique (workspace_id, route_binding_id, node_ordinal),
  unique (workspace_id, route_binding_id, run_id, lane_id, stage_generation, node_id),
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation)
    references public.route_bindings(workspace_id, route_binding_id, run_id, lane_id, stage_generation) on delete restrict,
  check ((execution_kind = 'model' and deployment_revision_id is not null and capability_revision_id is not null
      and tariff_revision_id is not null and route_control_epoch is not null and credential_source_kind is not null and grant_ref is not null
      -- Version 1 provider attempts are capped by EXECUTION_MAX_ATTEMPTS_V1.
      and credential_epoch is not null and attempt_max <= 5 and local_adapter_proof_ref is null and local_control_epoch is null)
    or (execution_kind = 'local' and deployment_revision_id is null and capability_revision_id is null
      and tariff_revision_id is null and route_control_epoch is null and credential_source_kind is null and grant_ref is null
      and credential_epoch is null and local_adapter_proof_ref is not null and local_control_epoch is not null)),
  check (bound_node->>'nodeId' is not distinct from node_id
    and bound_node->>'executionKind' is not distinct from execution_kind
    and bound_node->>'routeOptionId' is not distinct from route_option_id
    and bound_node->>'routeRevision' is not distinct from route_revision
    and bound_node->>'deploymentRevisionId' is not distinct from deployment_revision_id::text
    and bound_node->>'capabilityRevisionId' is not distinct from capability_revision_id::text
    and bound_node->>'tariffRevisionId' is not distinct from tariff_revision_id::text
    and bound_node->>'routeControlEpoch' is not distinct from route_control_epoch::text
    and bound_node->>'credentialSourceKind' is not distinct from credential_source_kind
    and bound_node->>'grantRef' is not distinct from grant_ref::text
    and bound_node->>'credentialEpoch' is not distinct from credential_epoch::text
    and bound_node->>'localAdapterProofRef' is not distinct from local_adapter_proof_ref
    and bound_node->>'localControlEpoch' is not distinct from local_control_epoch::text
    and bound_node->>'inputUpper' is not distinct from input_upper
    and bound_node->>'outputUpper' is not distinct from output_upper
    and bound_node->>'attemptMax' is not distinct from attempt_max::text
    and (bound_node->>'deadlineUtc')::timestamptz = deadline_at)
);

create table public.route_binding_invalidation_events (
  invalidation_id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  route_binding_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null,
  reason_catalog_revision text not null,
  reason_code text not null,
  evidence_digest text not null check (evidence_digest ~ '^[0-9a-f]{64}$'),
  actor_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation)
    references public.route_bindings(workspace_id, route_binding_id, run_id, lane_id, stage_generation) on delete restrict,
  foreign key (reason_catalog_revision, reason_code)
    references public.routing_reason_catalog(catalog_revision, reason_code) on delete restrict
);

create trigger route_decisions_append_only before update or delete on public.route_decisions
  for each row execute function private.reject_append_only_change();
create trigger route_candidate_diagnostics_append_only before update or delete on public.route_candidate_diagnostics
  for each row execute function private.reject_append_only_change();
create trigger route_bindings_append_only before update or delete on public.route_bindings
  for each row execute function private.reject_append_only_change();
create trigger route_bound_nodes_append_only before update or delete on public.route_bound_nodes
  for each row execute function private.reject_append_only_change();
create trigger route_binding_invalidations_append_only before update or delete on public.route_binding_invalidation_events
  for each row execute function private.reject_append_only_change();

alter table public.route_decisions enable row level security;
alter table public.route_candidate_diagnostics enable row level security;
alter table public.route_bindings enable row level security;
alter table public.route_bound_nodes enable row level security;
alter table public.route_binding_invalidation_events enable row level security;
revoke all on public.route_decisions, public.route_candidate_diagnostics, public.route_bindings,
  public.route_bound_nodes, public.route_binding_invalidation_events
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on public.route_decisions, public.route_candidate_diagnostics, public.route_bindings,
  public.route_bound_nodes, public.route_binding_invalidation_events to noitra_rpc_owner;
grant select on public.run_lanes, public.catalog_snapshots, public.routing_policy_profiles,
  public.routing_cost_model_revisions, public.routing_reason_catalog, public.deployment_revisions,
  public.registry_capability_revisions, public.tariff_revisions, public.registry_managed_pool_grants,
  public.registry_credential_entitlements to noitra_rpc_owner;
grant select on private.plan_decisions, private.plan_candidates to noitra_rpc_owner;
