-- N4-05 immutable plan decisions, candidates, node specs and final contracts.

alter table public.assessment_stage_results
  add constraint assessment_stage_attempt_lineage_unique
  unique (workspace_id, run_id, lane_id, stage_generation, attempt_id);

create table private.plan_decisions (
  workspace_id uuid not null,
  decision_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  lease_fence bigint not null check (lease_fence > 0),
  status text not null check (status in ('prepared', 'partial', 'blocked', 'clarify')),
  decision_digest text not null check (decision_digest ~ '^[0-9a-f]{64}$'),
  decision_body jsonb not null check (jsonb_typeof(decision_body) = 'object'
    and octet_length(convert_to(decision_body::text, 'UTF8')) <= 16384),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 16384),
  reason_codes text[] not null default '{}',
  created_at timestamptz not null default clock_timestamp(),
  is_winner boolean not null default true check (is_winner),
  primary key (workspace_id, decision_id),
  unique (workspace_id, run_id, lane_id, stage_generation, decision_id),
  unique (workspace_id, run_id, lane_id, stage_generation, lease_fence),
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  check (convert_from(canonical_body, 'UTF8')::jsonb = decision_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = decision_digest),
  check (cardinality(reason_codes) <= 16 and array_position(reason_codes, null) is null),
  check ((status in ('blocked', 'clarify') and cardinality(reason_codes) > 0)
      or status in ('prepared', 'partial'))
);
create unique index plan_decisions_one_winner
  on private.plan_decisions(workspace_id, run_id, lane_id, stage_generation) where is_winner;
create index plan_decisions_history
  on private.plan_decisions(workspace_id, run_id, lane_id, stage_generation, created_at, decision_id);

create table private.plan_input_refs (
  workspace_id uuid not null,
  decision_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null,
  assessment_attempt_id uuid not null,
  scope_id uuid not null,
  pack_id uuid not null,
  policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
  catalog_revision_id uuid references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  intake_digest text not null check (intake_digest ~ '^[0-9a-f]{64}$'),
  assessment_digest text not null check (assessment_digest ~ '^[0-9a-f]{64}$'),
  scope_digest text not null check (scope_digest ~ '^[0-9a-f]{64}$'),
  pack_digest text not null check (pack_digest ~ '^[0-9a-f]{64}$'),
  membership_epoch bigint not null check (membership_epoch > 0),
  policy_epoch bigint not null check (policy_epoch > 0),
  catalog_epoch bigint check (catalog_epoch is null or catalog_epoch > 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, decision_id),
  foreign key (workspace_id, run_id, lane_id, stage_generation, decision_id)
    references private.plan_decisions(workspace_id, run_id, lane_id, stage_generation, decision_id) on delete restrict,
  foreign key (workspace_id, run_id, lane_id, stage_generation, assessment_attempt_id)
    references public.assessment_stage_results(workspace_id, run_id, lane_id, stage_generation, attempt_id) on delete restrict,
  foreign key (workspace_id, scope_id, run_id, lane_id, stage_generation)
    references private.context_scopes(workspace_id, scope_id, run_id, lane_id, stage_generation) on delete restrict,
  foreign key (workspace_id, run_id, lane_id, stage_generation, pack_id)
    references private.context_packs(workspace_id, run_id, lane_id, stage_generation, pack_id) on delete restrict,
  check ((catalog_revision_id is null) = (catalog_epoch is null))
);

create table private.plan_candidates (
  workspace_id uuid not null,
  decision_id uuid not null,
  candidate_id uuid not null default gen_random_uuid(),
  candidate_ordinal smallint not null check (candidate_ordinal between 0 and 2),
  candidate_digest text not null check (candidate_digest ~ '^[0-9a-f]{64}$'),
  candidate_body jsonb not null check (jsonb_typeof(candidate_body) = 'object'
    and octet_length(convert_to(candidate_body::text, 'UTF8')) <= 98304),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 98304),
  resource_upper_bound jsonb not null check (jsonb_typeof(resource_upper_bound) = 'object'
    and octet_length(convert_to(resource_upper_bound::text, 'UTF8')) <= 4096),
  catalog_revision_id uuid not null,
  catalog_revision text not null check (length(catalog_revision) between 1 and 128),
  recipe_revision_id uuid not null,
  recipe_revision text not null check (length(recipe_revision) between 1 and 128),
  recipe_epoch bigint not null check (recipe_epoch > 0),
  template_revision_id uuid not null,
  template_revision text not null check (length(template_revision) between 1 and 128),
  template_epoch bigint not null check (template_epoch > 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, candidate_id),
  unique (workspace_id, decision_id, candidate_id),
  unique (workspace_id, decision_id, candidate_ordinal),
  unique (workspace_id, decision_id, candidate_digest),
  foreign key (workspace_id, decision_id) references private.plan_decisions(workspace_id, decision_id) on delete restrict,
  foreign key (catalog_revision_id, catalog_revision)
    references private.planning_catalog_revisions(catalog_revision_id, revision) on delete restrict,
  foreign key (recipe_revision_id, catalog_revision_id, recipe_revision)
    references private.planning_recipe_revisions(recipe_revision_id, catalog_revision_id, revision) on delete restrict,
  foreign key (template_revision_id, catalog_revision_id, template_revision)
    references private.planning_template_revisions(template_revision_id, catalog_revision_id, revision) on delete restrict,
  check (convert_from(canonical_body, 'UTF8')::jsonb = candidate_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = candidate_digest),
  check (coalesce((resource_upper_bound->>'maxMaterializedBytes')::bigint, -1) between 0 and 262144
      and coalesce((resource_upper_bound->>'maxOutputTokens')::bigint, -1) between 0 and 2147483647
      and coalesce((resource_upper_bound->>'maxDispatchAttempts')::bigint, -1) between 0 and 4
      and coalesce((resource_upper_bound->>'maxWallMs')::bigint, -1) between 0 and 300000)
);

create table private.plan_node_specs (
  workspace_id uuid not null,
  candidate_id uuid not null,
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  node_ordinal smallint not null check (node_ordinal between 0 and 15),
  node_kind text not null check (node_kind in ('read_evidence', 'local_transform', 'generate', 'verify', 'render', 'assemble', 'select')),
  recipe_step_ref text not null check (recipe_step_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:@#/-]{0,191}$'),
  node_spec jsonb not null check (jsonb_typeof(node_spec) = 'object'
    and octet_length(convert_to(node_spec::text, 'UTF8')) <= 16384),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, candidate_id, node_id),
  unique (workspace_id, candidate_id, node_ordinal),
  foreign key (workspace_id, candidate_id) references private.plan_candidates(workspace_id, candidate_id) on delete restrict,
  check (node_spec->>'id' is not null and node_spec->>'kind' is not null
      and node_spec->>'recipeStepRef' is not null
      and node_spec->>'id' = node_id and node_spec->>'kind' = node_kind
      and node_spec->>'recipeStepRef' = recipe_step_ref)
);

create table private.plan_final_contract_refs (
  workspace_id uuid not null,
  candidate_id uuid not null,
  deliverable_id text not null check (deliverable_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  node_id text not null,
  port text not null check (port ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$'),
  schema_revision_id uuid not null references private.planning_schema_revisions(schema_revision_id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, candidate_id, deliverable_id),
  foreign key (workspace_id, candidate_id, node_id)
    references private.plan_node_specs(workspace_id, candidate_id, node_id) on delete restrict
);

create table private.plan_mandatory_gates (
  workspace_id uuid not null,
  candidate_id uuid not null,
  gate_id text not null check (gate_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  node_id text not null,
  target_ids text[] not null check (cardinality(target_ids) between 1 and 128
    and array_position(target_ids, null) is null),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, candidate_id, gate_id),
  foreign key (workspace_id, candidate_id, node_id)
    references private.plan_node_specs(workspace_id, candidate_id, node_id) on delete restrict
);

create function private.reject_plan_result_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;

create trigger plan_decisions_append_only before update or delete on private.plan_decisions
  for each row execute function private.reject_plan_result_change();
create trigger plan_input_refs_append_only before update or delete on private.plan_input_refs
  for each row execute function private.reject_plan_result_change();
create trigger plan_candidates_append_only before update or delete on private.plan_candidates
  for each row execute function private.reject_plan_result_change();
create trigger plan_node_specs_append_only before update or delete on private.plan_node_specs
  for each row execute function private.reject_plan_result_change();
create trigger plan_final_contract_refs_append_only before update or delete on private.plan_final_contract_refs
  for each row execute function private.reject_plan_result_change();
create trigger plan_mandatory_gates_append_only before update or delete on private.plan_mandatory_gates
  for each row execute function private.reject_plan_result_change();

alter table private.plan_decisions enable row level security;
alter table private.plan_input_refs enable row level security;
alter table private.plan_candidates enable row level security;
alter table private.plan_node_specs enable row level security;
alter table private.plan_final_contract_refs enable row level security;
alter table private.plan_mandatory_gates enable row level security;
revoke all on private.plan_decisions, private.plan_input_refs, private.plan_candidates,
  private.plan_node_specs, private.plan_final_contract_refs, private.plan_mandatory_gates
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.reject_plan_result_change() from public, anon, authenticated;

grant usage on schema private to noitra_rpc_owner, noitra_worker;
grant select, insert on private.plan_decisions, private.plan_input_refs, private.plan_candidates,
  private.plan_node_specs, private.plan_final_contract_refs, private.plan_mandatory_gates to noitra_rpc_owner;
grant select on public.assessment_stage_results, public.run_lanes, public.runs,
  public.memberships, public.policy_revisions to noitra_rpc_owner;
grant select on private.context_scopes, private.context_packs, private.context_pack_source_refs,
  private.context_scope_members, private.context_scope_member_objectives, private.context_scope_member_purposes,
  private.planning_catalog_revisions, private.planning_catalog_live_status,
  private.planning_recipe_revisions, private.planning_recipe_step_revisions,
  private.planning_recipe_live_status, private.planning_schema_revisions to noitra_rpc_owner;
