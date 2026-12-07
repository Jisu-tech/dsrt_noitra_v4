-- N4-05 fenced planning claim/read/publish commands and transactional handoff.

alter table public.assessment_pipeline_pins
  add column planning_catalog_revision_id uuid references private.planning_catalog_revisions(catalog_revision_id) on delete restrict;
alter table public.assessment_pipeline_pins
  add constraint assessment_pipeline_planning_catalog_required
  check (planning_catalog_revision_id is not null) not valid;

create function private.reject_planning_pipeline_pin_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;
create trigger assessment_pipeline_pins_append_only
  before update or delete on public.assessment_pipeline_pins
  for each row execute function private.reject_planning_pipeline_pin_change();

create function private.pin_planning_catalog_revision()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_revision text; v_catalog_revision_id uuid;
begin
  select r.manifest->>'planningCatalogRevision' into v_revision from public.runs r
   where r.workspace_id = new.workspace_id and r.id = new.run_id;
  if v_revision is null or length(v_revision) not between 1 and 128 then
    raise exception 'PLANNING_CATALOG_PIN_REQUIRED' using errcode = 'P0001';
  end if;
  select c.catalog_revision_id into v_catalog_revision_id
    from private.planning_catalog_revisions c
    join private.planning_catalog_live_status s on s.catalog_revision_id = c.catalog_revision_id and s.status = 'active'
   where c.revision = v_revision;
  if v_catalog_revision_id is null then raise exception 'PLANNING_CATALOG_UNAVAILABLE' using errcode = 'P0001'; end if;
  if new.planning_catalog_revision_id is not null
     and new.planning_catalog_revision_id <> v_catalog_revision_id then
    raise exception 'PLANNING_CATALOG_PIN_MISMATCH' using errcode = 'P0001';
  end if;
  new.planning_catalog_revision_id := v_catalog_revision_id;
  return new;
end
$$;
create trigger assessment_pipeline_planning_catalog_pin
  before insert on public.assessment_pipeline_pins
  for each row execute function private.pin_planning_catalog_revision();

create table private.planning_jobs (
  workspace_id uuid not null,
  planning_job_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  context_outbox_id uuid not null,
  pack_id uuid not null,
  state text not null default 'ready' check (state in ('ready', 'leased', 'completed', 'failed', 'cancelled')),
  ready_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  fence bigint not null default 0 check (fence >= 0),
  attempts integer not null default 0 check (attempts between 0 and 2),
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  primary key (workspace_id, planning_job_id),
  unique (workspace_id, run_id, lane_id, stage_generation),
  unique (workspace_id, context_outbox_id),
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  foreign key (workspace_id, context_outbox_id)
    references private.context_handoff_outbox(workspace_id, outbox_id) on delete restrict,
  foreign key (workspace_id, run_id, lane_id, stage_generation, pack_id)
    references private.context_packs(workspace_id, run_id, lane_id, stage_generation, pack_id) on delete restrict,
  check ((state = 'leased' and lease_owner is not null and lease_until is not null and completed_at is null)
      or (state = 'ready' and lease_owner is null and lease_until is null and completed_at is null)
      or (state in ('completed', 'failed', 'cancelled') and lease_owner is null and lease_until is null and completed_at is not null))
);
create index planning_jobs_ready on private.planning_jobs(ready_at, created_at, planning_job_id) where state = 'ready';
create index planning_jobs_expired_lease on private.planning_jobs(lease_until, created_at, planning_job_id) where state = 'leased';

create table private.planning_job_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  planning_job_id uuid not null,
  run_id uuid not null,
  event_type text not null check (event_type in ('queued', 'claimed', 'retry_scheduled', 'published', 'clarify', 'blocked', 'failed', 'cancelled')),
  lease_fence bigint not null check (lease_fence >= 0),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  foreign key (workspace_id, planning_job_id) references private.planning_jobs(workspace_id, planning_job_id) on delete restrict,
  foreign key (workspace_id, run_id) references public.runs(workspace_id, id) on delete restrict
);
create index planning_job_events_job on private.planning_job_events(workspace_id, planning_job_id, created_at, event_id);

create table private.route_handoff_outbox (
  workspace_id uuid not null,
  outbox_id uuid not null default gen_random_uuid(),
  decision_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  event_type text not null check (event_type in ('route_prepared', 'route_partial')),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, outbox_id),
  unique (workspace_id, run_id, lane_id, stage_generation),
  foreign key (workspace_id, run_id, lane_id, stage_generation, decision_id)
    references private.plan_decisions(workspace_id, run_id, lane_id, stage_generation, decision_id) on delete restrict
);

alter table public.jobs drop constraint jobs_gate_state_check;
alter table public.jobs add constraint jobs_gate_state_check
  check (gate_state in ('open', 'preflight', 'assessment', 'context', 'planning', 'routing', 'blocked'));

create function private.reject_planning_command_event_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;

create function private.queue_planning_job_from_context_handoff()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.planning_jobs(workspace_id, run_id, lane_id, stage_generation, context_outbox_id, pack_id)
  values (new.workspace_id, new.run_id, new.lane_id, new.stage_generation, new.outbox_id, new.pack_id);
  insert into private.planning_job_events(workspace_id, planning_job_id, run_id, event_type, lease_fence)
  select new.workspace_id, j.planning_job_id, new.run_id, 'queued', 0
    from private.planning_jobs j where j.workspace_id = new.workspace_id
      and j.run_id = new.run_id and j.lane_id = new.lane_id and j.stage_generation = new.stage_generation;
  update public.jobs set gate_state = 'planning'
   where workspace_id = new.workspace_id and run_id = new.run_id and lane_id = new.lane_id
     and state = 'ready' and gate_state = 'context';
  return new;
end
$$;

create trigger planning_job_from_context_handoff after insert on private.context_handoff_outbox
  for each row execute function private.queue_planning_job_from_context_handoff();
create trigger planning_job_events_append_only before update or delete on private.planning_job_events
  for each row execute function private.reject_planning_command_event_change();
create trigger route_handoff_outbox_append_only before update or delete on private.route_handoff_outbox
  for each row execute function private.reject_planning_command_event_change();

create function private.claim_planning_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.planning_jobs%rowtype; v_pack private.context_packs%rowtype;
  v_scope private.context_scopes%rowtype; v_run public.runs%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job from private.planning_jobs j
   join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   join public.workspaces w on w.id = j.workspace_id and w.state = 'active'
   join public.memberships m on m.workspace_id = j.workspace_id and m.user_id = r.user_id and m.state = 'active'
   join private.context_packs p on p.workspace_id = j.workspace_id and p.pack_id = j.pack_id and p.is_winner
   join private.context_scopes s on s.workspace_id = p.workspace_id and s.scope_id = p.scope_id
     and s.membership_epoch = m.epoch and s.principal_id = r.user_id
   join public.assessment_policy_live_status ps on ps.policy_revision_id = s.policy_revision_id and ps.status = 'active'
   join public.assessment_pipeline_pins ap on ap.workspace_id = j.workspace_id and ap.run_id = j.run_id
   join private.planning_catalog_live_status cls on cls.catalog_revision_id = ap.planning_catalog_revision_id and cls.status = 'active'
   join private.context_handoff_outbox o on o.workspace_id = j.workspace_id and o.outbox_id = j.context_outbox_id
   where (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and j.attempts < 2 and r.status in ('queued', 'running')
     and p.disposition in ('ready', 'partial', 'needs_segmented_plan')
   order by j.ready_at, j.created_at, j.planning_job_id
   limit 1 for update of j skip locked;
  if not found then return null; end if;
  update private.planning_jobs set state = 'leased', lease_owner = p_worker,
    lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
    fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and planning_job_id = v_job.planning_job_id
   returning * into v_job;
  insert into private.planning_job_events(workspace_id, planning_job_id, run_id, event_type, lease_fence)
  values (v_job.workspace_id, v_job.planning_job_id, v_job.run_id, 'claimed', v_job.fence);
  select * into v_pack from private.context_packs p where p.workspace_id = v_job.workspace_id and p.pack_id = v_job.pack_id;
  select * into v_scope from private.context_scopes s where s.workspace_id = v_job.workspace_id and s.scope_id = v_pack.scope_id;
  select * into v_run from public.runs r where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id;
  return jsonb_build_object('schemaVersion', 1, 'workspaceId', v_job.workspace_id,
    'runId', v_job.run_id, 'quoteId', v_run.quote_id, 'laneId', v_job.lane_id, 'stageGeneration', v_job.stage_generation,
    'planningJobId', v_job.planning_job_id, 'fence', v_job.fence::text, 'attempt', v_job.attempts,
    'mode', v_scope.mode, 'lane', v_scope.lane_kind, 'scopeId', v_scope.scope_id,
    'scopeDigest', v_scope.scope_digest, 'assessmentDigest', v_scope.assessment_digest,
    'intakeDigest', v_scope.intake_digest, 'packId', v_pack.pack_id, 'packDigest', v_pack.pack_digest,
    'policyRevisionId', v_scope.policy_revision_id, 'membershipEpoch', v_scope.membership_epoch,
    'contextDisposition', v_pack.disposition);
end
$$;

create function private.read_planning_inputs(
  p_worker uuid, p_workspace_id uuid, p_planning_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.planning_jobs%rowtype; v_run public.runs%rowtype;
  v_scope private.context_scopes%rowtype; v_pack private.context_packs%rowtype;
  v_assessment public.assessment_stage_results%rowtype; v_policy_status text;
  v_policy_planning_limits jsonb; v_admission_planning_limits jsonb;
  v_membership public.memberships%rowtype; v_source record; v_catalog_revision_id uuid; v_catalog_revision text;
  v_catalog_epoch bigint; v_catalog_digest text; v_catalog_schema_version integer; v_catalog_manifest jsonb;
begin
  select r.* into v_run from public.runs r
   join private.planning_jobs j on j.workspace_id = r.workspace_id and j.run_id = r.id
   where j.workspace_id = p_workspace_id and j.planning_job_id = p_planning_job_id for update of r;
  if not found or v_run.status not in ('queued', 'running') then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_job from private.planning_jobs j
   where j.workspace_id = p_workspace_id and j.planning_job_id = p_planning_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until < clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_membership from public.memberships m
   where m.workspace_id = p_workspace_id and m.user_id = v_run.user_id and m.state = 'active' for share;
  if not found then raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001'; end if;
  select * into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.run_id = v_job.run_id and s.lane_id = v_job.lane_id
     and s.stage_generation = v_job.stage_generation for share;
  if not found or v_scope.principal_id <> v_run.user_id
     or v_scope.membership_epoch <> v_membership.epoch
     or exists (select 1 from private.context_scope_revocations x
       where x.workspace_id = p_workspace_id and x.scope_id = v_scope.scope_id) then
    raise exception 'CONTEXT_SCOPE_REVOKED' using errcode = 'P0001';
  end if;
  select * into v_pack from private.context_packs p
   where p.workspace_id = p_workspace_id and p.pack_id = v_job.pack_id and p.is_winner for share;
  if not found or v_pack.scope_id <> v_scope.scope_id
     or v_pack.disposition not in ('ready', 'partial', 'needs_segmented_plan') then
    raise exception 'CONTEXT_PACK_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_assessment from public.assessment_stage_results a
   where a.workspace_id = p_workspace_id and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.is_winner for share;
  if not found or v_assessment.disposition not in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict')
     or v_assessment.body is null or v_assessment.body_digest <> v_scope.assessment_digest then
    raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_scope.policy_revision_id for share;
  if v_policy_status is distinct from 'active' then raise exception 'POLICY_REVOKED' using errcode = 'P0001'; end if;
  select pr.policy #> '{planning,limits}' into v_policy_planning_limits
    from public.policy_revisions pr where pr.id = v_scope.policy_revision_id and pr.state = 'approved';
  if not found then raise exception 'POLICY_UNAVAILABLE' using errcode = 'P0001'; end if;
  select q.limits -> 'planning' into v_admission_planning_limits
    from public.quotes q where q.workspace_id = p_workspace_id and q.id = v_run.quote_id
      and q.consumed_run_id = v_run.id for share;
  if not found then raise exception 'QUOTE_UNAVAILABLE' using errcode = 'P0001'; end if;
  select c.catalog_revision_id, c.revision, s.epoch, c.digest, c.manifest_schema_version, c.manifest
    into v_catalog_revision_id, v_catalog_revision, v_catalog_epoch, v_catalog_digest, v_catalog_schema_version, v_catalog_manifest
    from public.assessment_pipeline_pins ap
    join private.planning_catalog_revisions c on c.catalog_revision_id = ap.planning_catalog_revision_id
    join private.planning_catalog_live_status s on s.catalog_revision_id = c.catalog_revision_id and s.status = 'active'
   where ap.workspace_id = p_workspace_id and ap.run_id = v_job.run_id for share of s;
  if v_catalog_revision_id is null then raise exception 'PLANNING_CATALOG_UNAVAILABLE' using errcode = 'P0001'; end if;
  if v_scope.mode <> 'work' and exists (
    select 1 from private.context_pack_source_refs pr
    join private.context_source_versions sv on sv.workspace_id = pr.workspace_id and sv.source_version_id = pr.source_version_id
    where pr.workspace_id = p_workspace_id and pr.pack_id = v_pack.pack_id and sv.source_kind in ('turn', 'memory')
  ) then raise exception 'WAR_CONTEXT_FORBIDDEN' using errcode = 'P0001'; end if;
  for v_source in
    select distinct pr.source_version_id, mo.objective_id
      from private.context_pack_source_refs pr
      join private.context_scope_member_objectives mo on mo.workspace_id = pr.workspace_id
        and mo.scope_id = pr.scope_id and mo.source_version_id = pr.source_version_id
      join private.context_scope_member_purposes mp on mp.workspace_id = mo.workspace_id
        and mp.scope_id = mo.scope_id and mp.source_version_id = mo.source_version_id
        and mp.purpose = 'planning'
     where pr.workspace_id = p_workspace_id and pr.pack_id = v_pack.pack_id
  loop
    if not private.context_source_accessible(p_workspace_id, v_scope.scope_id,
      v_source.source_version_id, v_source.objective_id, 'planning') then
      raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001';
    end if;
  end loop;
  if not exists (select 1 from private.context_pack_source_refs pr
      join private.context_source_versions sv on sv.workspace_id = pr.workspace_id and sv.source_version_id = pr.source_version_id
      where pr.workspace_id = p_workspace_id and pr.pack_id = v_pack.pack_id and sv.source_kind = 'task') then
    raise exception 'PLAN_TASK_SOURCE_REQUIRED' using errcode = 'P0001';
  end if;
  return jsonb_build_object('schemaVersion', 1, 'workspaceId', p_workspace_id,
    'runId', v_job.run_id, 'quoteId', v_run.quote_id, 'laneId', v_job.lane_id, 'stageGeneration', v_job.stage_generation,
    'planningJobId', v_job.planning_job_id, 'fence', v_job.fence::text,
    'assessment', jsonb_build_object('attemptId', v_assessment.attempt_id,
      'digest', v_assessment.body_digest, 'body', v_assessment.body),
    'scope', jsonb_build_object('scopeId', v_scope.scope_id, 'digest', v_scope.scope_digest,
      'body', v_scope.scope_body, 'membershipEpoch', v_scope.membership_epoch,
      'policyRevisionId', v_scope.policy_revision_id, 'catalogRevisionId', v_catalog_revision_id,
      'catalogRevision', v_catalog_revision, 'catalogEpoch', v_catalog_epoch::text,
      'catalogDigest', v_catalog_digest, 'catalogSchemaVersion', v_catalog_schema_version,
      'catalogManifest', v_catalog_manifest,
      'eligibleRecipeRefs', coalesce((
        select jsonb_agg(r.recipe_id || '@' || r.revision order by r.recipe_id, r.revision)
          from private.planning_recipe_revisions r
          join private.planning_recipe_live_status ls on ls.recipe_revision_id = r.recipe_revision_id
         where r.catalog_revision_id = v_catalog_revision_id and r.approval_state = 'approved' and ls.status = 'active'
      ), '[]'::jsonb),
      'eligibleTemplateRefs', coalesce((
        select jsonb_agg(t.template_id || '@' || t.revision order by t.template_id, t.revision)
          from private.planning_template_revisions t
          join private.planning_template_live_status ls on ls.template_revision_id = t.template_revision_id
         where t.catalog_revision_id = v_catalog_revision_id and t.approval_state = 'approved' and ls.status = 'active'
      ), '[]'::jsonb),
      'allowedSchemaRefs', coalesce((
        select jsonb_agg(distinct s.schema_ref order by s.schema_ref)
          from private.planning_schema_revisions s
          join private.planning_recipe_step_output_schemas os on os.schema_revision_id = s.schema_revision_id
          join private.planning_recipe_revisions r on r.recipe_revision_id = os.recipe_revision_id
          join private.planning_recipe_live_status ls on ls.recipe_revision_id = r.recipe_revision_id
         where r.catalog_revision_id = v_catalog_revision_id and r.approval_state = 'approved'
           and ls.status = 'active' and s.approval_state = 'approved'
      ), '[]'::jsonb),
      'liveRevocations', coalesce((
        select jsonb_agg(jsonb_build_object('recipeId', r.recipe_id, 'revision', r.revision)
          order by r.recipe_id, r.revision)
          from private.planning_recipe_revisions r
          join private.planning_recipe_live_status ls on ls.recipe_revision_id = r.recipe_revision_id
         where r.catalog_revision_id = v_catalog_revision_id and ls.status = 'revoked'
      ), '[]'::jsonb)),
    'planningLimitSources', jsonb_build_object('policyRevisionId', v_scope.policy_revision_id,
      'quoteId', v_run.quote_id, 'policy', v_policy_planning_limits, 'admission', v_admission_planning_limits),
    'contextPack', jsonb_build_object('packId', v_pack.pack_id, 'digest', v_pack.pack_digest,
      'disposition', v_pack.disposition, 'body', v_pack.pack_body));
end
$$;

create function private.publish_planning_decision(
  p_worker uuid, p_workspace_id uuid, p_planning_job_id uuid, p_fence bigint,
  p_decision_body jsonb, p_decision_canonical bytea, p_candidates jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.planning_jobs%rowtype;
  v_run public.runs%rowtype;
  v_scope private.context_scopes%rowtype;
  v_pack private.context_packs%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
  v_membership public.memberships%rowtype;
  v_policy_status text;
  v_policy_revision text;
  v_catalog_revision text;
  v_catalog_id uuid;
  v_catalog_epoch bigint;
  v_recipe_revision text;
  v_recipe_revision_id uuid;
  v_recipe_epoch bigint;
  v_recipe_id text;
  v_template_revision_id uuid;
  v_template_revision text;
  v_template_epoch bigint;
  v_status text;
  v_decision_id uuid := gen_random_uuid();
  v_decision_digest text;
  v_candidate jsonb;
  v_body jsonb;
  v_candidate_id uuid;
  v_candidate_digest text;
  v_node jsonb;
  v_node_ordinal integer;
  v_node_id text;
  v_step_ref text;
  v_final jsonb;
  v_output jsonb;
  v_port jsonb;
  v_schema_revision_id uuid;
  v_reason_codes text[];
  v_source record;
  v_candidate_count integer := 0;
  v_seq bigint;
  v_route_event text;
  v_branch jsonb;
  v_assessed_branch jsonb;
  v_guarded_candidate jsonb;
  v_expected_objectives jsonb;
  v_expected_capabilities jsonb;
  v_guarded_branch_count integer := 0;
begin
  if p_decision_body is null or jsonb_typeof(p_decision_body) <> 'object'
     or p_decision_canonical is null or octet_length(p_decision_canonical) not between 1 and 16384
     or convert_from(p_decision_canonical, 'UTF8')::jsonb is distinct from p_decision_body
     or p_candidates is null or jsonb_typeof(p_candidates) <> 'array'
     or jsonb_array_length(p_candidates) > 3 then
    raise exception 'INVALID_PLAN_DECISION' using errcode = 'P0001';
  end if;
  v_decision_digest := encode(extensions.digest(p_decision_canonical, 'sha256'), 'hex');
  select r.* into v_run from public.runs r
   join private.planning_jobs j on j.workspace_id = r.workspace_id and j.run_id = r.id
   where j.workspace_id = p_workspace_id and j.planning_job_id = p_planning_job_id for update of r;
  if not found or v_run.status not in ('queued', 'running') then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_job from private.planning_jobs j
   where j.workspace_id = p_workspace_id and j.planning_job_id = p_planning_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until < clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_membership from public.memberships m
   where m.workspace_id = p_workspace_id and m.user_id = v_run.user_id and m.state = 'active' for share;
  if not found then raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001'; end if;
  select * into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.run_id = v_job.run_id and s.lane_id = v_job.lane_id
     and s.stage_generation = v_job.stage_generation for share;
  if not found then raise exception 'CONTEXT_SCOPE_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_pack from private.context_packs p
   where p.workspace_id = p_workspace_id and p.pack_id = v_job.pack_id and p.is_winner for share;
  if not found then raise exception 'CONTEXT_PACK_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_assessment from public.assessment_stage_results a
   where a.workspace_id = p_workspace_id and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.is_winner for share;
  if not found or v_pack.scope_id <> v_scope.scope_id
     or v_assessment.body_digest <> v_scope.assessment_digest
     or v_membership.epoch <> v_scope.membership_epoch
     or exists (select 1 from private.context_scope_revocations x
       where x.workspace_id = p_workspace_id and x.scope_id = v_scope.scope_id) then
    raise exception 'PLAN_INPUT_INTEGRITY_FAILED' using errcode = 'P0001';
  end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_scope.policy_revision_id for share;
  if v_policy_status is distinct from 'active' then raise exception 'POLICY_REVOKED' using errcode = 'P0001'; end if;
  select p.revision into v_policy_revision from public.policy_revisions p
   where p.id = v_scope.policy_revision_id and p.state = 'approved';
  if v_policy_revision is null then raise exception 'POLICY_UNAVAILABLE' using errcode = 'P0001'; end if;

  v_status := p_decision_body->>'status';
  if p_decision_body->>'schemaVersion' is distinct from '1'
     or v_status is null
     or v_status not in ('prepared', 'partial', 'blocked', 'clarify')
     or jsonb_typeof(p_decision_body->'candidateDigests') is distinct from 'array'
     or (v_status in ('prepared', 'partial') and jsonb_array_length(p_candidates) = 0)
     or (v_status = 'blocked' and (jsonb_array_length(p_candidates) <> 0
       or jsonb_array_length(p_decision_body->'candidateDigests') <> 0))
     or (v_status = 'clarify' and p_decision_body ? 'guardedBranches'
       and jsonb_typeof(p_decision_body->'guardedBranches') is distinct from 'array')
     or (v_status <> 'clarify' and p_decision_body ? 'guardedBranches')
     or (v_status = 'clarify' and not (p_decision_body ? 'guardedBranches')
       and (jsonb_array_length(p_candidates) <> 0 or jsonb_array_length(p_decision_body->'candidateDigests') <> 0))
     or (v_status = 'clarify' and jsonb_typeof(p_decision_body->'guardedBranches') = 'array'
       and (jsonb_array_length(p_decision_body->'guardedBranches') not between 1 and 2
         or jsonb_array_length(p_candidates) = 0 or jsonb_array_length(p_decision_body->'candidateDigests') = 0)) then
    raise exception 'INVALID_PLAN_DECISION' using errcode = 'P0001';
  end if;
  select array_agg(value order by ordinality) into v_reason_codes
    from jsonb_array_elements_text(coalesce(p_decision_body->'reasonCodes', '[]'::jsonb)) with ordinality;
  v_reason_codes := coalesce(v_reason_codes, '{}');
  if jsonb_typeof(coalesce(p_decision_body->'reasonCodes', '[]'::jsonb)) <> 'array'
     or (v_status = 'partial' and (jsonb_typeof(p_decision_body->'continuedObjectiveIds') <> 'array'
       or jsonb_typeof(p_decision_body->'omittedObjectiveIds') <> 'array'
       or jsonb_typeof(p_decision_body->'omissionReasons') <> 'array')) then
    raise exception 'INVALID_PLAN_DECISION' using errcode = 'P0001';
  end if;
  if v_status in ('blocked', 'clarify') and cardinality(v_reason_codes) = 0 then
    raise exception 'PLAN_REASON_REQUIRED' using errcode = 'P0001';
  end if;
  if v_status = 'clarify' and jsonb_typeof(p_decision_body->'guardedBranches') = 'array' then
    if v_assessment.body#>>'{decision,kind}' is distinct from 'conditional'
       or jsonb_array_length(v_assessment.body#>'{decision,branches}') <> jsonb_array_length(p_decision_body->'guardedBranches') then
      raise exception 'PLAN_CONDITIONAL_BRANCH_MISMATCH' using errcode = 'P0001';
    end if;
    for v_branch, v_guarded_branch_count in
      select value, ordinality::integer - 1
        from jsonb_array_elements(p_decision_body->'guardedBranches') with ordinality
    loop
      v_assessed_branch := v_assessment.body#>'{decision,branches}'->v_guarded_branch_count;
      if jsonb_typeof(v_branch) is distinct from 'object'
         or (case when jsonb_typeof(v_branch) = 'object' then
           v_branch - array['branchId','condition','allowedObjectiveIds','eligibleCapabilityRequirementIds','candidateDigest']::text[] <> '{}'::jsonb
           or not (v_branch ?& array['branchId','condition','allowedObjectiveIds','eligibleCapabilityRequirementIds','candidateDigest'])
           else true end)
         or v_branch->>'branchId' is distinct from 'branch.' || v_guarded_branch_count::text
         or v_branch->>'condition' is distinct from v_assessed_branch->>'condition'
         or jsonb_typeof(v_branch->'allowedObjectiveIds') is distinct from 'array'
         or jsonb_typeof(v_branch->'eligibleCapabilityRequirementIds') is distinct from 'array'
         or v_branch->>'candidateDigest' is null then
        raise exception 'PLAN_CONDITIONAL_BRANCH_MISMATCH' using errcode = 'P0001';
      end if;
      select coalesce(jsonb_agg(x.value order by x.value), '[]'::jsonb) into v_expected_objectives
        from jsonb_array_elements_text(v_assessed_branch->'allowedIds') x(value)
       where x.value in (select jsonb_array_elements_text(v_pack.pack_body->'admittedObjectiveIds'));
      select coalesce(jsonb_agg(requirement.value->>'id' order by requirement.value->>'id'), '[]'::jsonb) into v_expected_capabilities
        from jsonb_array_elements(v_assessment.body->'requirements') as requirement(value)
       where coalesce((requirement.value->>'required')::boolean, false)
         and requirement.value->>'objectiveId' in (select jsonb_array_elements_text(v_expected_objectives));
      select value into v_guarded_candidate from jsonb_array_elements(p_candidates) c(value)
       where c.value->>'digest' = v_branch->>'candidateDigest';
      if v_branch->'allowedObjectiveIds' is distinct from v_expected_objectives
         or v_branch->'eligibleCapabilityRequirementIds' is distinct from v_expected_capabilities
         or v_guarded_candidate is null
         or (v_guarded_candidate->'body')->'continuedObjectiveIds' is distinct from v_expected_objectives
         or jsonb_typeof((v_guarded_candidate->'body')->'continuedObjectiveIds') is distinct from 'array'
         or jsonb_typeof((v_guarded_candidate->'body')->'omittedObjectiveIds') is distinct from 'array'
         or jsonb_array_length(case when jsonb_typeof((v_guarded_candidate->'body')->'omittedObjectiveIds') = 'array'
           then (v_guarded_candidate->'body')->'omittedObjectiveIds' else '[]'::jsonb end) <> 0
         or exists (
           select 1 from jsonb_array_elements(case
             when jsonb_typeof((v_guarded_candidate->'body')->'nodes') = 'array'
             then (v_guarded_candidate->'body')->'nodes' else '[]'::jsonb end) node(value)
            where jsonb_typeof(node.value->'objectiveIds') is distinct from 'array'
               or jsonb_typeof(node.value->'capabilityRequirementIds') is distinct from 'array'
               or exists (select 1 from jsonb_array_elements_text(case
                    when jsonb_typeof(node.value->'objectiveIds') = 'array' then node.value->'objectiveIds' else '[]'::jsonb end) objective(value)
                  where objective.value not in (select jsonb_array_elements_text(v_expected_objectives)))
               or exists (select 1 from jsonb_array_elements_text(case
                    when jsonb_typeof(node.value->'capabilityRequirementIds') = 'array' then node.value->'capabilityRequirementIds' else '[]'::jsonb end) capability(value)
                  where capability.value not in (select jsonb_array_elements_text(v_expected_capabilities)))
         ) then
        raise exception 'PLAN_CONDITIONAL_BRANCH_MISMATCH' using errcode = 'P0001';
      end if;
    end loop;
  end if;
  if exists (select 1 from unnest(v_reason_codes) as c(value) where c.value !~ '^[A-Z][A-Z0-9_]{0,63}$')
     or (v_pack.disposition = 'partial' and v_status <> 'partial') then
    raise exception 'INVALID_PLAN_DECISION' using errcode = 'P0001';
  end if;
  if v_status in ('prepared', 'partial')
     or (v_status = 'clarify' and jsonb_typeof(p_decision_body->'guardedBranches') = 'array') then
    select c.catalog_revision_id, c.revision, s.epoch into v_catalog_id, v_catalog_revision, v_catalog_epoch
      from public.assessment_pipeline_pins ap
      join private.planning_catalog_revisions c on c.catalog_revision_id = ap.planning_catalog_revision_id
      join private.planning_catalog_live_status s on s.catalog_revision_id = c.catalog_revision_id and s.status = 'active'
     where ap.workspace_id = p_workspace_id and ap.run_id = v_job.run_id for share of s;
    if v_catalog_id is null then raise exception 'PLAN_RECIPE_UNAVAILABLE' using errcode = 'P0001'; end if;
    if (p_candidates->0->'body')->>'recipeCatalogRevision' is distinct from v_catalog_revision then
      raise exception 'PLAN_INPUT_INTEGRITY_FAILED' using errcode = 'P0001';
    end if;
  end if;

  insert into private.plan_decisions(workspace_id, decision_id, run_id, lane_id, stage_generation,
    lease_fence, status, decision_digest, decision_body, canonical_body, reason_codes)
  values (p_workspace_id, v_decision_id, v_job.run_id, v_job.lane_id, v_job.stage_generation,
    p_fence, v_status, v_decision_digest, p_decision_body, p_decision_canonical, v_reason_codes);
  insert into private.plan_input_refs(workspace_id, decision_id, run_id, lane_id, stage_generation,
    assessment_attempt_id, scope_id, pack_id, policy_revision_id, catalog_revision_id,
    intake_digest, assessment_digest, scope_digest, pack_digest, membership_epoch, policy_epoch, catalog_epoch)
  values (p_workspace_id, v_decision_id, v_job.run_id, v_job.lane_id, v_job.stage_generation,
    v_assessment.attempt_id, v_scope.scope_id, v_pack.pack_id, v_scope.policy_revision_id, v_catalog_id,
    v_scope.intake_digest, v_scope.assessment_digest, v_scope.scope_digest, v_pack.pack_digest,
    v_scope.membership_epoch,
    (select s.epoch from public.assessment_policy_live_status s where s.policy_revision_id = v_scope.policy_revision_id),
    v_catalog_epoch);

  for v_source in
    select distinct pr.source_version_id, mo.objective_id
      from private.context_pack_source_refs pr
      join private.context_scope_member_objectives mo on mo.workspace_id = pr.workspace_id
        and mo.scope_id = pr.scope_id and mo.source_version_id = pr.source_version_id
      join private.context_scope_member_purposes mp on mp.workspace_id = mo.workspace_id
        and mp.scope_id = mo.scope_id and mp.source_version_id = mo.source_version_id
        and mp.purpose = 'planning'
     where pr.workspace_id = p_workspace_id and pr.pack_id = v_pack.pack_id
  loop
    if not private.context_source_accessible(p_workspace_id, v_scope.scope_id,
      v_source.source_version_id, v_source.objective_id, 'planning') then
      raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001';
    end if;
  end loop;

  for v_candidate, v_node_ordinal in
    select value, ordinality::integer - 1 from jsonb_array_elements(p_candidates) with ordinality
  loop
    v_candidate_count := v_candidate_count + 1;
    v_body := v_candidate->'body';
    v_candidate_digest := v_candidate->>'digest';
    if v_candidate->>'schemaVersion' is distinct from '1' or jsonb_typeof(v_body) <> 'object'
       or v_candidate_digest is null or v_candidate_digest !~ '^[0-9a-f]{64}$' or v_candidate->>'canonicalBody' is null
       or octet_length(convert_to(v_candidate->>'canonicalBody', 'UTF8')) not between 1 and 98304
       or convert_from(convert_to(v_candidate->>'canonicalBody', 'UTF8'), 'UTF8')::jsonb is distinct from v_body
       or encode(extensions.digest(convert_to(v_candidate->>'canonicalBody', 'UTF8'), 'sha256'), 'hex') <> v_candidate_digest then
      raise exception 'PLAN_CANDIDATE_DIGEST_MISMATCH' using errcode = 'P0001';
    end if;
    if v_body->>'schemaVersion' is distinct from '1'
       or v_body->>'intakeDigest' is distinct from v_scope.intake_digest
       or v_body->>'assessmentDigest' is distinct from v_assessment.body_digest
       or v_body->>'contextPackDigest' is distinct from v_pack.pack_digest
       or v_body->>'scopeDigest' is distinct from v_scope.scope_digest
       or v_body->>'policyRevision' is distinct from v_policy_revision
       or v_body->>'recipeCatalogRevision' is distinct from v_catalog_revision
       or v_body->>'lane' is distinct from v_scope.lane_kind
       or v_body->>'mode' is distinct from v_scope.mode
       or jsonb_typeof(v_body->'nodes') is distinct from 'array'
       or jsonb_array_length(v_body->'nodes') not between 1 and 16
       or jsonb_typeof(v_body->'finalPorts') is distinct from 'array'
       or jsonb_array_length(v_body->'finalPorts') not between 1 and 32 then
      raise exception 'PLAN_INPUT_INTEGRITY_FAILED' using errcode = 'P0001';
    end if;
    if v_pack.disposition = 'needs_segmented_plan'
       and (v_body->>'strategy' is distinct from 'segmented'
         or v_body->>'coverageManifestDigest' is distinct from v_pack.pack_body->>'coverageManifestDigest') then
      raise exception 'PLAN_COVERAGE_MANIFEST_REQUIRED' using errcode = 'P0001';
    end if;
    if jsonb_array_length(coalesce(p_decision_body->'candidateDigests', '[]'::jsonb)) < v_candidate_count
       or p_decision_body->'candidateDigests'->>(v_candidate_count - 1) is distinct from v_candidate_digest then
      raise exception 'PLAN_CANDIDATE_SET_MISMATCH' using errcode = 'P0001';
    end if;

    v_recipe_revision := v_body->>'recipeRevision';
    v_step_ref := v_body#>>'{nodes,0,recipeStepRef}';
    v_recipe_id := split_part(v_step_ref, '@', 1);
    select r.recipe_revision_id, ls.epoch into v_recipe_revision_id, v_recipe_epoch
      from private.planning_recipe_revisions r
      join private.planning_recipe_live_status ls on ls.recipe_revision_id = r.recipe_revision_id and ls.status = 'active'
     where r.catalog_revision_id = v_catalog_id and r.recipe_id = v_recipe_id
       and r.revision = v_recipe_revision and r.approval_state = 'approved' for share of ls;
    if v_recipe_revision_id is null then raise exception 'PLAN_RECIPE_UNAVAILABLE' using errcode = 'P0001'; end if;
    v_template_revision := v_body->>'templateRevision';
    select t.template_revision_id, ls.epoch into v_template_revision_id, v_template_epoch
      from private.planning_template_revisions t
      join private.planning_template_live_status ls on ls.template_revision_id = t.template_revision_id and ls.status = 'active'
     where t.catalog_revision_id = v_catalog_id and t.template_id = v_body->>'templateId'
       and t.revision = v_template_revision and t.approval_state = 'approved' for share of ls;
    if v_template_revision_id is null then raise exception 'PLAN_TEMPLATE_UNAVAILABLE' using errcode = 'P0001'; end if;
    v_candidate_id := gen_random_uuid();
    insert into private.plan_candidates(workspace_id, decision_id, candidate_id, candidate_ordinal,
      candidate_digest, candidate_body, canonical_body, resource_upper_bound,
      catalog_revision_id, catalog_revision, recipe_revision_id, recipe_revision, recipe_epoch,
      template_revision_id, template_revision, template_epoch)
    values (p_workspace_id, v_decision_id, v_candidate_id, v_candidate_count - 1,
      v_candidate_digest, v_body, convert_to(v_candidate->>'canonicalBody', 'UTF8'),
      v_candidate->'resourceUpperBound', v_catalog_id, v_catalog_revision,
      v_recipe_revision_id, v_recipe_revision, v_recipe_epoch,
      v_template_revision_id, v_template_revision, v_template_epoch);

    if (select count(distinct n.value->>'id') from jsonb_array_elements(v_body->'nodes') n(value))
       <> jsonb_array_length(v_body->'nodes') then raise exception 'PLAN_GRAPH_INVALID' using errcode = 'P0001'; end if;
    for v_node, v_node_ordinal in
      select value, ordinality::integer - 1 from jsonb_array_elements(v_body->'nodes') with ordinality
    loop
      v_node_id := v_node->>'id'; v_step_ref := v_node->>'recipeStepRef';
      if v_node_id is null or v_step_ref is null
         or not exists (select 1 from private.planning_recipe_step_revisions st
           where st.recipe_revision_id = v_recipe_revision_id and st.step_ref = v_step_ref
             and st.step_kind = v_node->>'kind') then
        raise exception 'PLAN_RECIPE_STEP_UNAVAILABLE' using errcode = 'P0001';
      end if;
      insert into private.plan_node_specs(workspace_id, candidate_id, node_id, node_ordinal,
        node_kind, recipe_step_ref, node_spec)
      values (p_workspace_id, v_candidate_id, v_node_id, v_node_ordinal,
        v_node->>'kind', v_step_ref, v_node);
      for v_port in select value from jsonb_array_elements(coalesce(v_node->'outputs', '[]'::jsonb)) loop
        if not exists (select 1 from private.planning_recipe_step_output_schemas os
            join private.planning_schema_revisions sr on sr.schema_revision_id = os.schema_revision_id
           where os.recipe_revision_id = v_recipe_revision_id and os.step_ref = v_step_ref
             and os.port = v_port->>'port' and sr.schema_ref = v_port->>'schemaRef'
             and sr.approval_state = 'approved') then
          raise exception 'PLAN_SCHEMA_UNAVAILABLE' using errcode = 'P0001';
        end if;
      end loop;
    end loop;

    for v_final in select value from jsonb_array_elements(coalesce(v_body->'finalPorts', '[]'::jsonb)) loop
      v_output := null;
      select o.value into v_output from jsonb_array_elements(
        (select n.value->'outputs' from jsonb_array_elements(v_body->'nodes') n(value)
          where n.value->>'id' = v_final->>'nodeId')) o(value)
       where o.value->>'port' = v_final->>'port';
      if v_output is null then raise exception 'PLAN_OUTPUT_BINDING_INVALID' using errcode = 'P0001'; end if;
      v_step_ref := (select n.recipe_step_ref from private.plan_node_specs n
        where n.workspace_id = p_workspace_id and n.candidate_id = v_candidate_id and n.node_id = v_final->>'nodeId');
      v_schema_revision_id := null;
      select os.schema_revision_id into v_schema_revision_id
        from private.planning_recipe_step_output_schemas os
        join private.planning_schema_revisions s on s.schema_revision_id = os.schema_revision_id
       where os.recipe_revision_id = v_recipe_revision_id and os.step_ref = v_step_ref
         and os.port = v_final->>'port' and s.schema_ref = v_output->>'schemaRef'
         and s.approval_state = 'approved';
      if v_schema_revision_id is null then raise exception 'PLAN_SCHEMA_UNAVAILABLE' using errcode = 'P0001'; end if;
      insert into private.plan_final_contract_refs(workspace_id, candidate_id, deliverable_id, node_id, port, schema_revision_id)
      values (p_workspace_id, v_candidate_id, v_final->>'deliverableId', v_final->>'nodeId', v_final->>'port', v_schema_revision_id);
    end loop;
    for v_final in select value from jsonb_array_elements(coalesce(v_body->'mandatoryChecks', '[]'::jsonb)) loop
      insert into private.plan_mandatory_gates(workspace_id, candidate_id, gate_id, node_id, target_ids)
      values (p_workspace_id, v_candidate_id, v_final->>'gateId', v_final->>'nodeId',
        array(select jsonb_array_elements_text(v_final->'targetIds')));
    end loop;
  end loop;
  if (v_status in ('prepared', 'partial')
      or (v_status = 'clarify' and jsonb_typeof(p_decision_body->'guardedBranches') = 'array'))
     and jsonb_array_length(p_decision_body->'candidateDigests') <> v_candidate_count then
    raise exception 'PLAN_CANDIDATE_SET_MISMATCH' using errcode = 'P0001';
  end if;

  update private.planning_jobs set state = 'completed', lease_owner = null, lease_until = null,
    completed_at = clock_timestamp()
   where workspace_id = p_workspace_id and planning_job_id = p_planning_job_id;
  if v_status in ('prepared', 'partial') then
    v_route_event := case when v_status = 'partial' then 'route_partial' else 'route_prepared' end;
    insert into private.route_handoff_outbox(workspace_id, decision_id, run_id, lane_id, stage_generation, event_type)
    values (p_workspace_id, v_decision_id, v_job.run_id, v_job.lane_id, v_job.stage_generation, v_route_event);
    update public.jobs set gate_state = 'routing'
     where workspace_id = p_workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
       and state = 'ready' and gate_state = 'planning';
  else
    update public.jobs set state = 'cancelled', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
       and state in ('ready', 'leased');
    update public.run_lanes set status = 'cancelled'
     where workspace_id = p_workspace_id and run_id = v_job.run_id and id = v_job.lane_id and status = 'queued';
  end if;
  insert into private.planning_job_events(workspace_id, planning_job_id, run_id, event_type, lease_fence, reason_code)
  values (p_workspace_id, p_planning_job_id, v_job.run_id,
    case when v_status in ('prepared', 'partial') then 'published' when v_status = 'blocked' then 'blocked'
      when v_status = 'clarify' then 'clarify' else 'failed' end,
    p_fence, case when cardinality(v_reason_codes) > 0 then v_reason_codes[1] else null end);
  select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
   where e.workspace_id = p_workspace_id and e.run_id = v_job.run_id;
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace_id, v_job.run_id, v_seq,
    case v_status when 'prepared' then 'PlanPrepared' when 'partial' then 'PlanPartial'
      when 'clarify' then 'PlanClarificationRequired' else 'PlanBlocked' end,
    jsonb_build_object('schemaVersion', 1, 'runId', v_job.run_id, 'seq', v_seq,
      'laneId', v_job.lane_id, 'stage', 'planning', 'disposition', v_status,
      'candidateCount', v_candidate_count,
      'reasonCategory', case when cardinality(v_reason_codes) > 0 then v_reason_codes[1] else null end));
  return jsonb_build_object('schemaVersion', 1, 'runId', v_job.run_id, 'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation, 'decisionId', v_decision_id,
    'status', v_status, 'candidateCount', v_candidate_count, 'routeQueued', v_status in ('prepared', 'partial'));
end
$$;

create function private.fail_planning_job(
  p_worker uuid, p_workspace_id uuid, p_planning_job_id uuid, p_fence bigint,
  p_reason_code text, p_retryable boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.planning_jobs%rowtype;
  v_run public.runs%rowtype;
  v_retry boolean;
  v_open_lanes boolean;
begin
  if p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_REASON_CODE' using errcode = 'P0001';
  end if;
  select r.* into v_run from public.runs r
   join private.planning_jobs j on j.workspace_id = r.workspace_id and j.run_id = r.id
   where j.workspace_id = p_workspace_id and j.planning_job_id = p_planning_job_id for update of r;
  if not found then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_job from private.planning_jobs j
   where j.workspace_id = p_workspace_id and j.planning_job_id = p_planning_job_id for update;
  if v_job.state <> 'leased' or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until < clock_timestamp() then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  v_retry := p_retryable and v_job.attempts < 2 and v_run.status in ('queued', 'running');
  if v_retry then
    update private.planning_jobs set state = 'ready', ready_at = clock_timestamp() + interval '2 seconds',
      lease_owner = null, lease_until = null where workspace_id = p_workspace_id and planning_job_id = p_planning_job_id;
  else
    update private.planning_jobs set state = 'failed', lease_owner = null, lease_until = null,
      completed_at = clock_timestamp() where workspace_id = p_workspace_id and planning_job_id = p_planning_job_id;
    update public.jobs set state = 'failed', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
       and state in ('ready', 'leased');
    update public.run_lanes set status = 'failed'
     where workspace_id = p_workspace_id and run_id = v_job.run_id and id = v_job.lane_id
       and status in ('queued', 'running');
    select exists (select 1 from public.run_lanes l where l.workspace_id = p_workspace_id
      and l.run_id = v_job.run_id and l.status in ('queued', 'running')) into v_open_lanes;
    update public.runs set status = case when v_open_lanes then 'running' else 'incomplete' end,
      status_version = status_version + 1, updated_at = clock_timestamp()
     where workspace_id = p_workspace_id and id = v_job.run_id and status in ('queued', 'running');
  end if;
  insert into private.planning_job_events(workspace_id, planning_job_id, run_id, event_type, lease_fence, reason_code)
  values (p_workspace_id, p_planning_job_id, v_job.run_id,
    case when v_retry then 'retry_scheduled' else 'failed' end, p_fence, p_reason_code);
  return jsonb_build_object('schemaVersion', 1, 'runId', v_job.run_id,
    'planningJobId', p_planning_job_id, 'retryScheduled', v_retry, 'reasonCode', p_reason_code);
end
$$;

create function private.reap_expired_planning_jobs(p_limit integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_target record; v_job private.planning_jobs%rowtype; v_run public.runs%rowtype; v_count integer := 0;
  v_open_lanes boolean;
begin
  if p_limit not between 1 and 100 then raise exception 'INVALID_BATCH_SIZE' using errcode = 'P0001'; end if;
  for v_target in select j.workspace_id, j.planning_job_id from private.planning_jobs j
    where j.state = 'leased' and j.lease_until < clock_timestamp() and j.attempts >= 2
    order by j.lease_until, j.planning_job_id limit p_limit
  loop
    select r.* into v_run from public.runs r join private.planning_jobs j
      on j.workspace_id = r.workspace_id and j.run_id = r.id
     where j.workspace_id = v_target.workspace_id and j.planning_job_id = v_target.planning_job_id
       and j.state = 'leased' and j.lease_until < clock_timestamp()
     for update of r;
    if not found then continue; end if;
    select * into v_job from private.planning_jobs j
     where j.workspace_id = v_target.workspace_id and j.planning_job_id = v_target.planning_job_id for update;
    if v_job.state <> 'leased' or v_job.lease_until >= clock_timestamp() or v_job.attempts < 2 then continue; end if;
    update private.planning_jobs set state = 'failed', lease_owner = null, lease_until = null,
      completed_at = clock_timestamp() where workspace_id = v_job.workspace_id and planning_job_id = v_job.planning_job_id;
    update public.jobs set state = 'failed', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = v_job.workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
       and state in ('ready', 'leased');
    update public.run_lanes set status = 'failed'
     where workspace_id = v_job.workspace_id and run_id = v_job.run_id and id = v_job.lane_id
       and status in ('queued', 'running');
    insert into private.planning_job_events(workspace_id, planning_job_id, run_id, event_type, lease_fence, reason_code)
    values (v_job.workspace_id, v_job.planning_job_id, v_job.run_id, 'failed', v_job.fence, 'PLANNING_LEASE_EXHAUSTED');
    select exists (select 1 from public.run_lanes l where l.workspace_id = v_job.workspace_id
      and l.run_id = v_job.run_id and l.status in ('queued', 'running')) into v_open_lanes;
    update public.runs set status = case when v_open_lanes then 'running' else 'incomplete' end,
      status_version = status_version + 1, updated_at = clock_timestamp()
     where workspace_id = v_job.workspace_id and id = v_job.run_id and status in ('queued', 'running');
    v_count := v_count + 1;
  end loop;
  return v_count;
end
$$;

alter table private.planning_jobs enable row level security;
alter table private.planning_job_events enable row level security;
alter table private.route_handoff_outbox enable row level security;
revoke all on private.planning_jobs, private.planning_job_events, private.route_handoff_outbox
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.reject_planning_command_event_change() from public, anon, authenticated;
revoke all on function private.reject_planning_pipeline_pin_change() from public, anon, authenticated;
revoke all on function private.pin_planning_catalog_revision() from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.queue_planning_job_from_context_handoff() from public, anon, authenticated;
revoke all on function private.claim_planning_job(uuid, integer) from public, anon, authenticated;
revoke all on function private.read_planning_inputs(uuid, uuid, uuid, bigint) from public, anon, authenticated;
revoke all on function private.publish_planning_decision(uuid, uuid, uuid, bigint, jsonb, bytea, jsonb) from public, anon, authenticated;
revoke all on function private.fail_planning_job(uuid, uuid, uuid, bigint, text, boolean) from public, anon, authenticated;
revoke all on function private.reap_expired_planning_jobs(integer) from public, anon, authenticated;
alter function private.queue_planning_job_from_context_handoff() owner to noitra_rpc_owner;
alter function private.reject_planning_pipeline_pin_change() owner to noitra_rpc_owner;
alter function private.pin_planning_catalog_revision() owner to noitra_rpc_owner;
alter function private.claim_planning_job(uuid, integer) owner to noitra_rpc_owner;
alter function private.read_planning_inputs(uuid, uuid, uuid, bigint) owner to noitra_rpc_owner;
alter function private.publish_planning_decision(uuid, uuid, uuid, bigint, jsonb, bytea, jsonb) owner to noitra_rpc_owner;
alter function private.fail_planning_job(uuid, uuid, uuid, bigint, text, boolean) owner to noitra_rpc_owner;
alter function private.reap_expired_planning_jobs(integer) owner to noitra_rpc_owner;
revoke all on function private.context_source_accessible(uuid, uuid, uuid, text, text)
  from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.context_source_accessible(uuid, uuid, uuid, text, text) owner to noitra_rpc_owner;

grant select, insert, update on private.planning_jobs to noitra_rpc_owner;
grant select, insert on private.planning_job_events, private.route_handoff_outbox to noitra_rpc_owner;
grant select, update on public.jobs, public.run_lanes, public.runs to noitra_rpc_owner;
grant select on public.workspaces, public.memberships, public.assessment_policy_live_status to noitra_rpc_owner;
grant select on public.assessment_pipeline_pins to noitra_rpc_owner;
grant select on private.context_handoff_outbox, private.context_packs, private.context_scopes to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.claim_planning_job(uuid, integer) to noitra_worker;
grant select on public.assessment_stage_results, public.assessment_policy_live_status,
  public.policy_revisions, public.memberships to noitra_rpc_owner;
grant select, insert on public.run_events to noitra_rpc_owner;
grant select on private.context_scope_revocations, private.context_pack_source_refs,
  private.context_source_versions, private.context_scope_member_objectives,
  private.context_scope_member_purposes to noitra_rpc_owner;
grant execute on function private.context_source_accessible(uuid, uuid, uuid, text, text) to noitra_rpc_owner;
grant execute on function private.read_planning_inputs(uuid, uuid, uuid, bigint) to noitra_worker;
grant execute on function private.publish_planning_decision(uuid, uuid, uuid, bigint, jsonb, bytea, jsonb) to noitra_worker;
grant execute on function private.fail_planning_job(uuid, uuid, uuid, bigint, text, boolean) to noitra_worker;
grant execute on function private.reap_expired_planning_jobs(integer) to noitra_worker;
reset role;
