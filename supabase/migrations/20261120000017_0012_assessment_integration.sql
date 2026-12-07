-- N4-03 preflight barrier, fenced orchestration jobs, and transactional publication.

create table public.assessment_pipeline_pins (
  workspace_id uuid not null,
  run_id uuid not null,
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
  taxonomy_revision_id uuid not null references public.assessment_taxonomy_revisions(id) on delete restrict,
  stage_generation bigint not null check (stage_generation > 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, run_id),
  foreign key (workspace_id, run_id) references public.runs(workspace_id, id) on delete restrict
);

create table public.assessment_preflight_results (
  workspace_id uuid not null,
  run_id uuid not null,
  attempt_id uuid not null default gen_random_uuid(),
  lease_fence bigint not null check (lease_fence > 0),
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  disposition text not null check (disposition in ('allowed', 'blocked')),
  reason_category text check (reason_category is null or reason_category ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  is_winner boolean not null default true check (is_winner),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, attempt_id),
  unique (workspace_id, run_id, lease_fence),
  foreign key (workspace_id, run_id) references public.runs(workspace_id, id) on delete restrict,
  check ((disposition = 'blocked' and reason_category is not null)
      or (disposition = 'allowed' and reason_category is null))
);
create unique index assessment_preflight_one_winner
  on public.assessment_preflight_results(workspace_id, run_id) where is_winner;

create table public.assessment_orchestration_jobs (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  job_kind text not null check (job_kind in ('preflight', 'assessment', 'context')),
  lane_id uuid,
  stage_generation bigint not null check (stage_generation > 0),
  state text not null default 'ready' check (state in ('ready', 'leased', 'completed', 'failed', 'cancelled')),
  ready_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  fence bigint not null default 0 check (fence >= 0),
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, id),
  foreign key (workspace_id, run_id) references public.runs(workspace_id, id) on delete restrict,
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  check ((job_kind = 'preflight' and lane_id is null and stage_generation = 1)
      or (job_kind <> 'preflight' and lane_id is not null)),
  check ((state = 'leased' and lease_owner is not null and lease_until is not null)
      or (state <> 'leased' and lease_owner is null and lease_until is null))
);
create unique index assessment_preflight_job_per_run
  on public.assessment_orchestration_jobs(workspace_id, run_id) where job_kind = 'preflight';
create unique index assessment_job_per_stage
  on public.assessment_orchestration_jobs(workspace_id, run_id, lane_id, stage_generation)
  where job_kind = 'assessment';
create unique index context_job_per_stage
  on public.assessment_orchestration_jobs(workspace_id, run_id, lane_id, stage_generation)
  where job_kind = 'context';
create index assessment_jobs_ready
  on public.assessment_orchestration_jobs(ready_at, created_at, id) where state = 'ready';
create index assessment_jobs_expired_lease
  on public.assessment_orchestration_jobs(lease_until, created_at, id) where state = 'leased';

alter table public.jobs add column gate_state text not null default 'open'
  check (gate_state in ('open', 'preflight', 'assessment', 'context', 'blocked'));
create index jobs_ready_gate on public.jobs(gate_state, ready_at, workspace_id, run_id) where state = 'ready';

create table public.assessment_orchestration_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  job_id uuid,
  lease_fence bigint not null check (lease_fence >= 0),
  event_type text not null check (event_type in ('queued', 'claimed', 'preflight_published', 'assessment_published', 'context_queued', 'failed', 'cancelled')),
  reason_category text check (reason_category is null or reason_category ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  actor_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  foreign key (workspace_id, run_id) references public.runs(workspace_id, id) on delete restrict,
  foreign key (workspace_id, job_id) references public.assessment_orchestration_jobs(workspace_id, id) on delete restrict
);
create index assessment_orchestration_events_run on public.assessment_orchestration_events(workspace_id, run_id, created_at, event_id);

create function private.reject_assessment_orchestration_event_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;
create trigger assessment_preflight_results_append_only
  before update or delete on public.assessment_preflight_results
  for each row execute function private.reject_assessment_orchestration_event_change();
create trigger assessment_orchestration_events_append_only
  before update or delete on public.assessment_orchestration_events
  for each row execute function private.reject_assessment_orchestration_event_change();

alter table public.assessment_pipeline_pins enable row level security;
alter table public.assessment_preflight_results enable row level security;
alter table public.assessment_orchestration_jobs enable row level security;
alter table public.assessment_orchestration_events enable row level security;
revoke all on public.assessment_pipeline_pins, public.assessment_preflight_results,
  public.assessment_orchestration_jobs, public.assessment_orchestration_events
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.reject_assessment_orchestration_event_change() from public, anon, authenticated;

grant select, insert, update on public.assessment_pipeline_pins,
  public.assessment_orchestration_jobs to noitra_rpc_owner;
grant select, insert on public.assessment_preflight_results,
  public.assessment_orchestration_events to noitra_rpc_owner;
grant select, insert, update on public.jobs, public.run_lanes, public.runs to noitra_rpc_owner;
grant select on public.policy_revisions, public.assessment_taxonomy_revisions,
  public.assessment_policy_live_status, public.input_snapshots to noitra_rpc_owner;

create function private.assert_assessment_pipeline_admission()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_profile text; v_has_pins boolean; v_gate_state text;
begin
  select r.manifest->>'profile' into v_profile from public.runs r
   where r.workspace_id = new.workspace_id and r.id = new.run_id;
  if v_profile = 'fixture' then return null; end if;
  if not found then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select exists (select 1 from public.assessment_pipeline_pins p
    where p.workspace_id = new.workspace_id and p.run_id = new.run_id) into v_has_pins;
  if not v_has_pins then raise exception 'ASSESSMENT_PIPELINE_REQUIRED' using errcode = 'P0001'; end if;
  if tg_table_name = 'jobs' then
    select j.gate_state into v_gate_state from public.jobs j
     where j.workspace_id = new.workspace_id and j.run_id = new.run_id and j.lane_id = new.lane_id;
    if v_gate_state = 'open' then raise exception 'PREFLIGHT_GATE_REQUIRED' using errcode = 'P0001'; end if;
  end if;
  return null;
end
$$;

create constraint trigger runs_require_assessment_pipeline
  after insert on public.runs deferrable initially deferred
  for each row execute function private.assert_assessment_pipeline_admission();
create constraint trigger jobs_require_assessment_gate
  after insert on public.jobs deferrable initially deferred
  for each row execute function private.assert_assessment_pipeline_admission();
revoke all on function private.assert_assessment_pipeline_admission() from public, anon, authenticated;

-- The current fixture executor remains available only for explicitly fixture
-- jobs; future non-fixture lane jobs must pass the assessment gate.
set local role noitra_rpc_owner;
create or replace function private.claim_fixture_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.jobs%rowtype;
  v_manifest jsonb;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job
    from public.jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   where r.manifest->>'profile' = 'fixture'
     and j.gate_state = 'open'
     and (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
   order by j.ready_at, j.run_id
   limit 1 for update of j skip locked;
  if not found then return null; end if;
  update public.jobs
     set state = 'leased', lease_owner = p_worker,
         lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
         fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
   returning * into v_job;
  select r.manifest into v_manifest
    from public.runs r where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id for update;
  update public.runs set status = 'running', status_version = status_version + 1,
         updated_at = clock_timestamp()
   where workspace_id = v_job.workspace_id and id = v_job.run_id;
  update public.run_lanes set status = 'running'
   where workspace_id = v_job.workspace_id and id = v_job.lane_id and status = 'queued';
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  select v_job.workspace_id, v_job.run_id, coalesce(max(e.seq), 0) + 1,
         'StageStarted', jsonb_build_object('stage', 'fixture_execution', 'laneKind', v_job.kind)
    from public.run_events e where e.workspace_id = v_job.workspace_id and e.run_id = v_job.run_id;
  return jsonb_build_object('workspaceId', v_job.workspace_id, 'runId', v_job.run_id,
    'laneId', v_job.lane_id, 'kind', v_job.kind, 'fence', v_job.fence::text,
    'manifest', v_manifest, 'inputDigest', v_manifest->>'inputDigest');
end
$$;
reset role;

create function private.schedule_assessment_pipeline(
  p_workspace_id uuid,
  p_run_id uuid,
  p_policy_revision_id uuid,
  p_taxonomy_revision_id uuid,
  p_stage_generation bigint
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_input_digest text;
  v_preflight_job uuid;
  v_lane_id uuid;
  v_amplified_lane text;
begin
  if p_workspace_id is null or p_run_id is null or p_policy_revision_id is null
     or p_taxonomy_revision_id is null or p_stage_generation is null or p_stage_generation < 1 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_run from public.runs
   where workspace_id = p_workspace_id and id = p_run_id for update;
  if not found or v_run.status in ('succeeded', 'incomplete', 'failed', 'cancelled') then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_run.manifest->>'profile' = 'fixture' then
    raise exception 'PROFILE_MISMATCH' using errcode = 'P0001';
  end if;
  select i.digest into v_input_digest from public.input_snapshots i
   where i.workspace_id = p_workspace_id and i.id = v_run.input_id;
  if v_input_digest is null then raise exception 'INPUT_UNAVAILABLE' using errcode = 'P0001'; end if;
  if not exists (
    select 1 from public.policy_revisions p
    join public.assessment_policy_live_status s on s.policy_revision_id = p.id
    where p.id = p_policy_revision_id and p.state = 'approved' and s.status = 'active'
  ) then raise exception 'POLICY_UNAVAILABLE' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.assessment_taxonomy_revisions t where t.id = p_taxonomy_revision_id) then
    raise exception 'TAXONOMY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  insert into public.assessment_pipeline_pins(workspace_id, run_id, input_digest,
    policy_revision_id, taxonomy_revision_id, stage_generation)
  values (p_workspace_id, p_run_id, v_input_digest, p_policy_revision_id,
    p_taxonomy_revision_id, p_stage_generation)
  on conflict (workspace_id, run_id) do nothing;
  if not found and not exists (
    select 1 from public.assessment_pipeline_pins p
     where p.workspace_id = p_workspace_id and p.run_id = p_run_id
       and p.input_digest = v_input_digest and p.policy_revision_id = p_policy_revision_id
       and p.taxonomy_revision_id = p_taxonomy_revision_id and p.stage_generation = p_stage_generation
  ) then raise exception 'PIPELINE_ALREADY_PINNED' using errcode = 'P0001'; end if;

  insert into public.assessment_orchestration_jobs(workspace_id, run_id, job_kind, stage_generation)
  values (p_workspace_id, p_run_id, 'preflight', 1)
  on conflict (workspace_id, run_id) where job_kind = 'preflight' do nothing
  returning id into v_preflight_job;
  if v_preflight_job is null then
    select id into v_preflight_job from public.assessment_orchestration_jobs
     where workspace_id = p_workspace_id and run_id = p_run_id and job_kind = 'preflight';
    return v_preflight_job;
  end if;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence, event_type)
  values (p_workspace_id, p_run_id, v_preflight_job, 0, 'queued');

  v_amplified_lane := case v_run.kind when 'war_soul' then 'soul' else 'noitra' end;
  select l.id into v_lane_id from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = p_run_id and l.kind = v_amplified_lane;
  if v_lane_id is null then raise exception 'AMPLIFIED_LANE_UNAVAILABLE' using errcode = 'P0001'; end if;
  insert into public.assessment_orchestration_jobs(workspace_id, run_id, job_kind, lane_id, stage_generation)
  values (p_workspace_id, p_run_id, 'assessment', v_lane_id, p_stage_generation)
  on conflict (workspace_id, run_id, lane_id, stage_generation) where job_kind = 'assessment' do nothing;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence, event_type)
  select p_workspace_id, p_run_id, a.id, 0, 'queued'
    from public.assessment_orchestration_jobs a
   where a.workspace_id = p_workspace_id and a.run_id = p_run_id
     and a.lane_id = v_lane_id and a.stage_generation = p_stage_generation and a.job_kind = 'assessment'
     and not exists (select 1 from public.assessment_orchestration_events e
       where e.workspace_id = p_workspace_id and e.job_id = a.id and e.event_type = 'queued');
  update public.jobs set gate_state = case when kind = 'raw' then 'preflight' else 'assessment' end
   where workspace_id = p_workspace_id and run_id = p_run_id;
  return v_preflight_job;
end
$$;

create function private.claim_assessment_orchestration_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job public.assessment_orchestration_jobs%rowtype; v_pins public.assessment_pipeline_pins%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job from public.assessment_orchestration_jobs j
   join public.assessment_pipeline_pins pin
     on pin.workspace_id = j.workspace_id and pin.run_id = j.run_id
   join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   join public.policy_revisions policy on policy.id = pin.policy_revision_id
   join public.assessment_policy_live_status live on live.policy_revision_id = policy.id
   where (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and r.status in ('queued', 'running')
     and policy.state = 'approved' and live.status = 'active'
     and (j.job_kind = 'preflight' or exists (
       select 1 from public.assessment_preflight_results p
        where p.workspace_id = j.workspace_id and p.run_id = j.run_id
          and p.is_winner and p.disposition = 'allowed'
     ))
     and j.job_kind in ('preflight', 'assessment')
   order by j.ready_at, j.created_at, j.id
   limit 1 for update skip locked;
  if not found then return null; end if;
  update public.assessment_orchestration_jobs
     set state = 'leased', lease_owner = p_worker,
         lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
         fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and id = v_job.id returning * into v_job;
  select * into v_pins from public.assessment_pipeline_pins p
   where p.workspace_id = v_job.workspace_id and p.run_id = v_job.run_id;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence, event_type, actor_id)
  values (v_job.workspace_id, v_job.run_id, v_job.id, v_job.fence, 'claimed', p_worker);
  return jsonb_build_object('workspaceId', v_job.workspace_id, 'runId', v_job.run_id,
    'jobId', v_job.id, 'jobKind', v_job.job_kind, 'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation, 'fence', v_job.fence::text,
    'inputDigest', v_pins.input_digest, 'policyRevisionId', v_pins.policy_revision_id,
    'taxonomyRevisionId', v_pins.taxonomy_revision_id);
end
$$;

create function private.publish_assessment_preflight(
  p_worker uuid, p_workspace_id uuid, p_run_id uuid, p_job_id uuid, p_fence bigint,
  p_input_digest text, p_disposition text, p_reason_category text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job public.assessment_orchestration_jobs%rowtype; v_pins public.assessment_pipeline_pins%rowtype;
  v_run public.runs%rowtype; v_seq bigint; v_lane_id uuid; v_lane_kind text; v_run_status text;
  v_policy_status text;
begin
  -- Preserve the N4-01 run-first lock order used by admission and other writers.
  select * into v_run from public.runs
   where workspace_id = p_workspace_id and id = p_run_id for update;
  if not found then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_job from public.assessment_orchestration_jobs
   where workspace_id = p_workspace_id and id = p_job_id for update;
  if not found or v_job.run_id <> p_run_id or v_job.job_kind <> 'preflight'
     or v_job.state <> 'leased' or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until < clock_timestamp() then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  select * into v_pins from public.assessment_pipeline_pins where workspace_id = p_workspace_id and run_id = p_run_id;
  if v_run.status in ('succeeded', 'incomplete', 'failed', 'cancelled')
     or v_run.manifest->>'profile' = 'fixture'
     or v_pins.input_digest is null or p_input_digest is distinct from v_pins.input_digest
     or not exists (select 1 from public.input_snapshots i where i.workspace_id = p_workspace_id
       and i.id = v_run.input_id and i.digest = v_pins.input_digest) then
    raise exception 'INPUT_INTEGRITY_FAILED' using errcode = 'P0001';
  end if;
  if p_disposition not in ('allowed', 'blocked')
     or (p_disposition = 'blocked' and (p_reason_category is null or p_reason_category !~ '^[A-Z][A-Z0-9_]{0,63}$'))
     or (p_disposition = 'allowed' and p_reason_category is not null) then
    raise exception 'INVALID_PREFLIGHT_RESULT' using errcode = 'P0001';
  end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_pins.policy_revision_id for share;
  if v_policy_status is distinct from 'active' or not exists (
     select 1 from public.policy_revisions p where p.id = v_pins.policy_revision_id and p.state = 'approved'
  ) then
    raise exception 'POLICY_REVOKED' using errcode = 'P0001';
  end if;
  insert into public.assessment_preflight_results(workspace_id, run_id, lease_fence,
    input_digest, disposition, reason_category)
  values (p_workspace_id, p_run_id, p_fence, v_pins.input_digest, p_disposition, p_reason_category);
  update public.assessment_orchestration_jobs set state = 'completed', lease_owner = null, lease_until = null
   where workspace_id = p_workspace_id and id = p_job_id;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence,
    event_type, reason_category, actor_id)
  values (p_workspace_id, p_run_id, p_job_id, p_fence, 'preflight_published', p_reason_category, p_worker);

  if p_disposition = 'allowed' then
    update public.jobs set gate_state = 'open'
     where workspace_id = p_workspace_id and run_id = p_run_id and kind = 'raw' and gate_state = 'preflight';
    update public.jobs set gate_state = 'assessment'
     where workspace_id = p_workspace_id and run_id = p_run_id and kind <> 'raw' and gate_state = 'assessment';
  else
    update public.assessment_orchestration_jobs set state = 'cancelled', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and id <> p_job_id and state in ('ready', 'leased');
    update public.jobs set state = 'cancelled', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and state in ('ready', 'leased');
    update public.run_lanes set status = 'cancelled'
     where workspace_id = p_workspace_id and run_id = p_run_id and status = 'queued';
  end if;
  v_run_status := case when p_disposition = 'blocked' then 'incomplete' else 'running' end;
  update public.runs set status = v_run_status, status_version = status_version + 1,
    updated_at = clock_timestamp() where workspace_id = p_workspace_id and id = p_run_id;
  select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
   where e.workspace_id = p_workspace_id and e.run_id = p_run_id;
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace_id, p_run_id, v_seq, 'IntakePreflightCompleted',
    jsonb_build_object('schemaVersion', 1, 'runId', p_run_id, 'seq', v_seq,
      'stageDisposition', p_disposition, 'reasonCategory', p_reason_category));
  return jsonb_build_object('runId', p_run_id, 'disposition', p_disposition, 'status', v_run_status);
end
$$;

create function private.publish_assessment_result(
  p_worker uuid, p_workspace_id uuid, p_run_id uuid, p_lane_id uuid,
  p_job_id uuid, p_fence bigint, p_body jsonb, p_canonical_body bytea,
  p_protected_content_ref text, p_body_digest text, p_disposition text,
  p_reason_category text, p_method text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job public.assessment_orchestration_jobs%rowtype; v_pins public.assessment_pipeline_pins%rowtype;
  v_run public.runs%rowtype; v_lane_kind text; v_policy_revision text; v_taxonomy_revision text;
  v_seq bigint; v_attempt uuid; v_result jsonb; v_has_open_lanes boolean; v_policy_status text;
begin
  -- Run rows serialize event sequence and follow the shared writer lock order.
  select * into v_run from public.runs
   where workspace_id = p_workspace_id and id = p_run_id for update;
  if not found then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_job from public.assessment_orchestration_jobs
   where workspace_id = p_workspace_id and id = p_job_id for update;
  if not found or v_job.run_id <> p_run_id or v_job.lane_id <> p_lane_id
     or v_job.job_kind <> 'assessment' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until < clock_timestamp() then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  select * into v_pins from public.assessment_pipeline_pins where workspace_id = p_workspace_id and run_id = p_run_id;
  if not exists (select 1 from public.assessment_preflight_results p where p.workspace_id = p_workspace_id
       and p.run_id = p_run_id and p.is_winner and p.disposition = 'allowed') then
    raise exception 'PREFLIGHT_REQUIRED' using errcode = 'P0001';
  end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_pins.policy_revision_id for share;
  if v_run.status in ('succeeded', 'incomplete', 'failed', 'cancelled')
     or v_run.manifest->>'profile' = 'fixture'
     or v_policy_status is distinct from 'active'
     or not exists (select 1 from public.policy_revisions p where p.id = v_pins.policy_revision_id and p.state = 'approved') then
    raise exception 'POLICY_REVOKED' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.input_snapshots i where i.workspace_id = p_workspace_id
       and i.id = v_run.input_id and i.digest = v_pins.input_digest) then
    raise exception 'INPUT_INTEGRITY_FAILED' using errcode = 'P0001';
  end if;
  if v_job.stage_generation <> v_pins.stage_generation
     or p_disposition not in ('proceed', 'proceed_with_assumption', 'conditional', 'clarify', 'defer', 'partial', 'restrict', 'deny', 'blocked', 'failed')
     or p_method not in ('deterministic', 'assisted')
     or (p_reason_category is not null and p_reason_category !~ '^[A-Z][A-Z0-9_]{0,63}$')
     or (p_disposition in ('blocked', 'failed') and p_reason_category is null)
     or (p_body is null and (p_protected_content_ref is null or length(p_protected_content_ref) not between 1 and 512))
     or (p_body is not null and (jsonb_typeof(p_body) <> 'object' or p_protected_content_ref is not null))
     or p_body_digest is null or p_body_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_ASSESSMENT_RESULT' using errcode = 'P0001';
  end if;
  if p_body is not null and (p_canonical_body is null or octet_length(p_canonical_body) > 65536
      or encode(extensions.digest(p_canonical_body, 'sha256'), 'hex') <> p_body_digest
      or convert_from(p_canonical_body, 'UTF8')::jsonb is distinct from p_body) then
    raise exception 'ASSESSMENT_DIGEST_MISMATCH' using errcode = 'P0001';
  end if;
  if p_body is null and p_canonical_body is not null then
    raise exception 'INVALID_ASSESSMENT_RESULT' using errcode = 'P0001';
  end if;
  select l.kind into v_lane_kind from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = p_run_id and l.id = p_lane_id;
  if v_lane_kind not in ('soul', 'noitra')
     or v_lane_kind is distinct from (case v_run.kind when 'war_soul' then 'soul' else 'noitra' end) then
    raise exception 'LANE_FORBIDDEN' using errcode = 'P0001';
  end if;
  select p.revision into v_policy_revision from public.policy_revisions p where p.id = v_pins.policy_revision_id;
  select t.revision into v_taxonomy_revision from public.assessment_taxonomy_revisions t where t.id = v_pins.taxonomy_revision_id;
  if v_policy_revision is null or v_taxonomy_revision is null then
    raise exception 'PIN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if p_body is not null and (
    p_body->>'schemaVersion' is distinct from '1'
    or p_body->>'intakeDigest' is distinct from v_pins.input_digest
    or p_body->>'policyRevision' is distinct from v_policy_revision
    or p_body->>'taxonomyRevision' is distinct from v_taxonomy_revision
    or p_body->>'lane' is distinct from v_lane_kind
    or p_body->>'method' is distinct from p_method
  ) then
    raise exception 'ASSESSMENT_PIN_MISMATCH' using errcode = 'P0001';
  end if;
  insert into public.assessment_stage_results(workspace_id, run_id, lane_id, stage_generation,
    lease_fence, input_digest, policy_revision_id, taxonomy_revision_id, method,
    disposition, body_digest, body, protected_content_ref, reason_category, is_winner)
  values (p_workspace_id, p_run_id, p_lane_id, v_job.stage_generation, p_fence,
    v_pins.input_digest, v_pins.policy_revision_id, v_pins.taxonomy_revision_id, p_method,
    p_disposition, p_body_digest, p_body, p_protected_content_ref, p_reason_category, true)
  returning attempt_id into v_attempt;
  update public.assessment_orchestration_jobs set state = 'completed', lease_owner = null, lease_until = null
   where workspace_id = p_workspace_id and id = p_job_id;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence,
    event_type, reason_category, actor_id)
  values (p_workspace_id, p_run_id, p_job_id, p_fence, 'assessment_published', p_reason_category, p_worker);

  if p_disposition in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict') then
    insert into public.assessment_orchestration_jobs(workspace_id, run_id, job_kind, lane_id, stage_generation)
    values (p_workspace_id, p_run_id, 'context', p_lane_id, v_job.stage_generation)
    on conflict (workspace_id, run_id, lane_id, stage_generation) where job_kind = 'context' do nothing;
    insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence, event_type, actor_id)
    select p_workspace_id, p_run_id, c.id, 0, 'context_queued', p_worker
      from public.assessment_orchestration_jobs c
     where c.workspace_id = p_workspace_id and c.run_id = p_run_id
       and c.lane_id = p_lane_id and c.stage_generation = v_job.stage_generation and c.job_kind = 'context'
       and not exists (select 1 from public.assessment_orchestration_events e
         where e.workspace_id = p_workspace_id and e.job_id = c.id and e.event_type = 'context_queued');
    update public.jobs set gate_state = 'context'
     where workspace_id = p_workspace_id and run_id = p_run_id and lane_id = p_lane_id;
  else
    update public.jobs set state = 'cancelled', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and lane_id = p_lane_id and state in ('ready', 'leased');
    update public.run_lanes set status = 'cancelled'
     where workspace_id = p_workspace_id and run_id = p_run_id and id = p_lane_id and status = 'queued';
  end if;
  select exists (select 1 from public.run_lanes l where l.workspace_id = p_workspace_id
    and l.run_id = p_run_id and l.status in ('queued', 'running')) into v_has_open_lanes;
  update public.runs set status = case when v_has_open_lanes then 'running' else 'incomplete' end,
    status_version = status_version + 1,
    updated_at = clock_timestamp() where workspace_id = p_workspace_id and id = p_run_id;
  select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
   where e.workspace_id = p_workspace_id and e.run_id = p_run_id;
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace_id, p_run_id, v_seq, 'AssessmentCompleted',
    jsonb_build_object('schemaVersion', 1, 'runId', p_run_id, 'seq', v_seq,
      'stageDisposition', p_disposition, 'reasonCategory', p_reason_category));
  v_result := jsonb_build_object('runId', p_run_id, 'laneId', p_lane_id,
    'stageGeneration', v_job.stage_generation, 'attemptId', v_attempt,
    'disposition', p_disposition, 'contextQueued', p_disposition in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict'));
  return v_result;
end
$$;

revoke all on function private.schedule_assessment_pipeline(uuid, uuid, uuid, uuid, bigint) from public, anon, authenticated;
revoke all on function private.claim_assessment_orchestration_job(uuid, integer) from public, anon, authenticated;
revoke all on function private.publish_assessment_preflight(uuid, uuid, uuid, uuid, bigint, text, text, text) from public, anon, authenticated;
revoke all on function private.publish_assessment_result(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text, text, text, text, text) from public, anon, authenticated;
alter function private.schedule_assessment_pipeline(uuid, uuid, uuid, uuid, bigint) owner to noitra_rpc_owner;
alter function private.claim_assessment_orchestration_job(uuid, integer) owner to noitra_rpc_owner;
alter function private.publish_assessment_preflight(uuid, uuid, uuid, uuid, bigint, text, text, text) owner to noitra_rpc_owner;
alter function private.publish_assessment_result(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text, text, text, text, text) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.schedule_assessment_pipeline(uuid, uuid, uuid, uuid, bigint) to noitra_worker;
grant execute on function private.claim_assessment_orchestration_job(uuid, integer) to noitra_worker;
grant execute on function private.publish_assessment_preflight(uuid, uuid, uuid, uuid, bigint, text, text, text) to noitra_worker;
grant execute on function private.publish_assessment_result(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text, text, text, text, text) to noitra_worker;
grant execute on function private.claim_fixture_job(uuid, integer) to noitra_worker;
reset role;
