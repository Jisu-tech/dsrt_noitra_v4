-- N4-07 immutable route policy, cost model, qualification evidence and reason catalog.
-- This migration is an authored proposal and must not be applied before PostgreSQL qualification.

create table public.routing_cost_model_revisions (
  cost_model_revision_id uuid primary key default gen_random_uuid(),
  revision text not null unique check (length(revision) between 1 and 128),
  catalog_snapshot_id uuid not null references public.catalog_snapshots(id) on delete restrict,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  approval_state text not null check (approval_state in ('draft', 'approved', 'retired')),
  cost_model jsonb not null check (jsonb_typeof(cost_model) = 'object'
    and octet_length(convert_to(cost_model::text, 'UTF8')) <= 65536),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 65536),
  created_at timestamptz not null default clock_timestamp(),
  unique (cost_model_revision_id, revision),
  unique (cost_model_revision_id, catalog_snapshot_id, revision),
  unique (cost_model_revision_id, catalog_snapshot_id),
  check (cost_model->>'revision' is not distinct from revision
    and cost_model->>'catalogSnapshotId' is not distinct from catalog_snapshot_id::text),
  check (convert_from(canonical_body, 'UTF8')::jsonb = cost_model),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest)
);

-- Reuses N4-01 policy_revisions as the policy authority rather than creating a second policy catalog.
-- Keep this closed shape and every bound synchronized with RouteSearchPolicyV1.
create function private.valid_route_search_policy_v1(p_policy jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_key text;
  v_item text;
  v_seen text[];
  v_value numeric;
  v_max_items integer;
begin
  if p_policy is null or pg_catalog.jsonb_typeof(p_policy) is distinct from 'object'
     or (p_policy - array[
       'revision','minimumSampleCount','minimumConfidencePpm','minimumVerifiedPassPpm',
       'approvedVerifierRevisions','approvedLocalEvaluatorRevisions','currentRevocationEpoch',
       'maxExposureUsdMicros','maxWallMs','maxSearchExpansions','maxBeamWidth',
       'maxOptionsPerNode','independentVerifierGateIds'
     ]) <> '{}'::jsonb
     or (p_policy ?& array[
       'revision','minimumSampleCount','minimumConfidencePpm','minimumVerifiedPassPpm',
       'approvedVerifierRevisions','approvedLocalEvaluatorRevisions','currentRevocationEpoch',
       'maxExposureUsdMicros','maxWallMs','maxSearchExpansions','maxBeamWidth',
       'maxOptionsPerNode','independentVerifierGateIds'
     ]) is not true
     or pg_catalog.jsonb_typeof(p_policy->'revision') is distinct from 'string'
     or pg_catalog.length(p_policy->>'revision') not between 1 and 128
     or (p_policy->>'revision') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
     or pg_catalog.jsonb_typeof(p_policy->'maxExposureUsdMicros') is distinct from 'string'
     or (p_policy->>'maxExposureUsdMicros') !~ '^(0|[1-9][0-9]{0,23})$' then
    return false;
  end if;

  foreach v_key in array array[
    'minimumSampleCount','minimumConfidencePpm','minimumVerifiedPassPpm',
    'currentRevocationEpoch','maxWallMs','maxSearchExpansions','maxBeamWidth','maxOptionsPerNode'
  ] loop
    if pg_catalog.jsonb_typeof(p_policy->v_key) is distinct from 'number'
       or coalesce(p_policy->>v_key, '') !~ '^(0|[1-9][0-9]{0,15})$' then
      return false;
    end if;
    v_value := (p_policy->>v_key)::numeric;
    if (case v_key
      when 'minimumSampleCount' then v_value not between 1 and 100000000
      when 'minimumConfidencePpm' then v_value not between 1 and 999999
      when 'minimumVerifiedPassPpm' then v_value not between 0 and 1000000
      when 'currentRevocationEpoch' then v_value not between 0 and 9007199254740991
      when 'maxWallMs' then v_value not between 1 and 9007199254740991
      when 'maxSearchExpansions' then v_value not between 1 and 256
      when 'maxBeamWidth' then v_value not between 1 and 16
      when 'maxOptionsPerNode' then v_value not between 1 and 4
      else true
    end) then
      return false;
    end if;
  end loop;

  foreach v_key in array array[
    'approvedVerifierRevisions','approvedLocalEvaluatorRevisions','independentVerifierGateIds'
  ] loop
    if pg_catalog.jsonb_typeof(p_policy->v_key) is distinct from 'array' then return false; end if;
    v_max_items := case v_key when 'independentVerifierGateIds' then 32 else 64 end;
    if pg_catalog.jsonb_array_length(p_policy->v_key) > v_max_items then return false; end if;
    v_seen := array[]::text[];
    for v_item in select item.value from pg_catalog.jsonb_array_elements_text(p_policy->v_key) as item(value) loop
      if v_item is null or pg_catalog.length(v_item) not between 1 and 128
         or v_item !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
         or v_item = any(v_seen) then
        return false;
      end if;
      v_seen := pg_catalog.array_append(v_seen, v_item);
    end loop;
  end loop;
  return true;
exception when others then
  return false;
end;
$$;

revoke all on function private.valid_route_search_policy_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant execute on function private.valid_route_search_policy_v1(jsonb) to noitra_rpc_owner;

alter table public.catalog_snapshots
  add constraint catalog_snapshot_policy_pin_unique unique (id, policy_revision_id);
alter table public.registry_observations
  add constraint registry_observation_payload_digest_unique unique (id, captured_payload_digest);

create table public.routing_policy_profiles (
  policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
  catalog_snapshot_id uuid not null references public.catalog_snapshots(id) on delete restrict,
  cost_model_revision_id uuid not null references public.routing_cost_model_revisions(cost_model_revision_id) on delete restrict,
  cost_model_revision text not null check (length(cost_model_revision) between 1 and 128),
  route_policy_digest text not null check (route_policy_digest ~ '^[0-9a-f]{64}$'),
  route_policy jsonb not null check (jsonb_typeof(route_policy) = 'object'
    and octet_length(convert_to(route_policy::text, 'UTF8')) <= 32768
    and private.valid_route_search_policy_v1(route_policy)),
  canonical_route_policy bytea not null check (octet_length(canonical_route_policy) between 1 and 32768),
  required_reason_catalog_revision text not null check (length(required_reason_catalog_revision) between 1 and 128),
  created_at timestamptz not null default clock_timestamp(),
  primary key (policy_revision_id, catalog_snapshot_id),
  foreign key (catalog_snapshot_id, policy_revision_id)
    references public.catalog_snapshots(id, policy_revision_id) on delete restrict,
  foreign key (cost_model_revision_id, catalog_snapshot_id, cost_model_revision)
    references public.routing_cost_model_revisions(cost_model_revision_id, catalog_snapshot_id, revision) on delete restrict,
  check (convert_from(canonical_route_policy, 'UTF8')::jsonb = route_policy),
  check (encode(extensions.digest(canonical_route_policy, 'sha256'), 'hex') = route_policy_digest)
);

create table public.routing_qualification_evidence (
  evidence_id uuid primary key default gen_random_uuid(),
  source_kind text not null check (source_kind in ('held_out_study', 'registry_observation', 'local_conformance', 'internal_approval')),
  source_ref text not null check (length(source_ref) between 1 and 512),
  source_digest text not null check (source_digest ~ '^[0-9a-f]{64}$'),
  registry_observation_id uuid,
  authority text not null check (authority in ('official_observation', 'approved_evaluator', 'internal_control')),
  observed_at timestamptz not null,
  valid_until timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  unique (evidence_id, source_digest),
  foreign key (registry_observation_id, source_digest)
    references public.registry_observations(id, captured_payload_digest) on delete restrict,
  check (valid_until is null or valid_until > observed_at),
  check ((source_kind = 'registry_observation') = (registry_observation_id is not null))
);

create table public.route_quality_qualifications (
  qualification_id uuid primary key default gen_random_uuid(),
  route_revision text not null check (length(route_revision) between 1 and 128),
  deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
  catalog_revision_id uuid not null references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  recipe_revision_id uuid not null references private.planning_recipe_revisions(recipe_revision_id) on delete restrict,
  recipe_revision text not null check (length(recipe_revision) between 1 and 128),
  task_stratum_digest text not null check (task_stratum_digest ~ '^[0-9a-f]{64}$'),
  verifier_revision text not null check (length(verifier_revision) between 1 and 128),
  study_digest text not null check (study_digest ~ '^[0-9a-f]{64}$'),
  sample_count integer not null check (sample_count between 1 and 100000000),
  confidence_ppm integer not null check (confidence_ppm between 1 and 999999),
  lower_bound_verified_pass_ppm integer not null check (lower_bound_verified_pass_ppm between 0 and 1000000),
  evaluated_at timestamptz not null,
  valid_until timestamptz not null check (valid_until > evaluated_at),
  revocation_epoch bigint not null check (revocation_epoch >= 0),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  qualification jsonb not null check (jsonb_typeof(qualification) = 'object'
    and octet_length(convert_to(qualification::text, 'UTF8')) <= 32768),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 32768),
  created_at timestamptz not null default clock_timestamp(),
  unique (qualification_id, digest),
  unique (route_revision, deployment_revision_id, recipe_revision_id, task_stratum_digest, verifier_revision, study_digest),
  foreign key (recipe_revision_id, catalog_revision_id, recipe_revision)
    references private.planning_recipe_revisions(recipe_revision_id, catalog_revision_id, revision) on delete restrict,
  check (convert_from(canonical_body, 'UTF8')::jsonb = qualification),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest),
  check (qualification->>'routeRevision' is not distinct from route_revision
    and qualification->>'deploymentRevision' is not distinct from deployment_revision_id::text
    and qualification->>'recipeRevision' is not distinct from recipe_revision
    and qualification->>'taskStratumDigest' is not distinct from task_stratum_digest
    and qualification->>'verifierRevision' is not distinct from verifier_revision
    and qualification->>'studyDigest' is not distinct from study_digest)
);

create table public.route_quality_qualification_evidence (
  qualification_id uuid not null references public.route_quality_qualifications(qualification_id) on delete restrict,
  evidence_id uuid not null references public.routing_qualification_evidence(evidence_id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  primary key (qualification_id, evidence_id)
);

create table public.local_adapter_qualifications (
  qualification_id uuid primary key default gen_random_uuid(),
  route_revision text not null check (length(route_revision) between 1 and 128),
  adapter_revision text not null check (length(adapter_revision) between 1 and 128),
  catalog_revision_id uuid not null references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  recipe_revision_id uuid not null references private.planning_recipe_revisions(recipe_revision_id) on delete restrict,
  recipe_revision text not null check (length(recipe_revision) between 1 and 128),
  task_stratum_digest text not null check (task_stratum_digest ~ '^[0-9a-f]{64}$'),
  implementation_digest text not null check (implementation_digest ~ '^[0-9a-f]{64}$'),
  conformance_study_digest text not null check (conformance_study_digest ~ '^[0-9a-f]{64}$'),
  evaluator_revision text not null check (length(evaluator_revision) between 1 and 128),
  evaluated_at timestamptz not null,
  valid_until timestamptz not null check (valid_until > evaluated_at),
  revocation_epoch bigint not null check (revocation_epoch >= 0),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  qualification jsonb not null check (jsonb_typeof(qualification) = 'object'
    and octet_length(convert_to(qualification::text, 'UTF8')) <= 32768),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 32768),
  created_at timestamptz not null default clock_timestamp(),
  unique (qualification_id, digest),
  unique (route_revision, adapter_revision, recipe_revision_id, task_stratum_digest, conformance_study_digest),
  foreign key (recipe_revision_id, catalog_revision_id, recipe_revision)
    references private.planning_recipe_revisions(recipe_revision_id, catalog_revision_id, revision) on delete restrict,
  check (convert_from(canonical_body, 'UTF8')::jsonb = qualification),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest),
  check (qualification->>'routeRevision' is not distinct from route_revision
    and qualification->>'adapterRevision' is not distinct from adapter_revision
    and qualification->>'recipeRevision' is not distinct from recipe_revision
    and qualification->>'taskStratumDigest' is not distinct from task_stratum_digest
    and qualification->>'implementationDigest' is not distinct from implementation_digest
    and qualification->>'conformanceStudyDigest' is not distinct from conformance_study_digest
    and qualification->>'evaluatorRevision' is not distinct from evaluator_revision)
);

create table public.local_adapter_qualification_evidence (
  qualification_id uuid not null references public.local_adapter_qualifications(qualification_id) on delete restrict,
  evidence_id uuid not null references public.routing_qualification_evidence(evidence_id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  primary key (qualification_id, evidence_id)
);

create table public.routing_reason_catalog (
  catalog_revision text not null check (length(catalog_revision) between 1 and 128),
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  public_category text not null check (public_category ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  disposition text not null check (disposition in ('block', 'retry_if_authorized', 'clarify', 're_quote')),
  retryable boolean not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (catalog_revision, reason_code),
  check ((disposition = 'retry_if_authorized') = retryable)
);

create trigger routing_cost_models_append_only before update or delete on public.routing_cost_model_revisions
  for each row execute function private.reject_append_only_change();
create trigger routing_policy_profiles_append_only before update or delete on public.routing_policy_profiles
  for each row execute function private.reject_append_only_change();
create trigger routing_qualification_evidence_append_only before update or delete on public.routing_qualification_evidence
  for each row execute function private.reject_append_only_change();
create trigger route_quality_qualifications_append_only before update or delete on public.route_quality_qualifications
  for each row execute function private.reject_append_only_change();
create trigger route_quality_evidence_append_only before update or delete on public.route_quality_qualification_evidence
  for each row execute function private.reject_append_only_change();
create trigger local_adapter_qualifications_append_only before update or delete on public.local_adapter_qualifications
  for each row execute function private.reject_append_only_change();
create trigger local_adapter_evidence_append_only before update or delete on public.local_adapter_qualification_evidence
  for each row execute function private.reject_append_only_change();
create trigger routing_reason_catalog_append_only before update or delete on public.routing_reason_catalog
  for each row execute function private.reject_append_only_change();

alter table public.routing_cost_model_revisions enable row level security;
alter table public.routing_policy_profiles enable row level security;
alter table public.routing_qualification_evidence enable row level security;
alter table public.route_quality_qualifications enable row level security;
alter table public.route_quality_qualification_evidence enable row level security;
alter table public.local_adapter_qualifications enable row level security;
alter table public.local_adapter_qualification_evidence enable row level security;
alter table public.routing_reason_catalog enable row level security;
revoke all on public.routing_cost_model_revisions, public.routing_policy_profiles,
  public.routing_qualification_evidence, public.route_quality_qualifications,
  public.route_quality_qualification_evidence, public.local_adapter_qualifications,
  public.local_adapter_qualification_evidence, public.routing_reason_catalog
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on public.routing_cost_model_revisions, public.routing_policy_profiles,
  public.routing_qualification_evidence, public.route_quality_qualifications,
  public.route_quality_qualification_evidence, public.local_adapter_qualifications,
  public.local_adapter_qualification_evidence, public.routing_reason_catalog to noitra_rpc_owner;
grant select on public.policy_revisions, public.catalog_snapshots, public.deployment_revisions,
  public.registry_observations to noitra_rpc_owner;
grant select on private.planning_recipe_revisions to noitra_rpc_owner;
