-- Add a plan-free, lease-fenced routing handoff for the raw lane of live BYOK Work.
-- Search jobs retain their existing plan handoff and claim contract.
begin;

alter table private.routing_jobs
  alter column plan_outbox_id drop not null,
  alter column plan_decision_id drop not null;

alter table private.routing_jobs
  add constraint routing_jobs_plan_handoff_pair
  check ((plan_outbox_id is null) = (plan_decision_id is null));

create function private.enqueue_work_byok_baseline_routing_job()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_job_id uuid;
begin
  if old.gate_state is distinct from 'preflight' or new.gate_state is distinct from 'open'
     or new.kind is distinct from 'raw' then
    return new;
  end if;

  select r.* into v_run from public.runs r
   where r.workspace_id = new.workspace_id and r.id = new.run_id for update;
  if not found or v_run.kind <> 'work' or v_run.status not in ('queued','running')
     or v_run.manifest->>'profile' <> 'live'
     or v_run.manifest->>'billingMode' <> 'provider_direct_byok'
     or v_run.manifest#>>'{routeSelection,kind}' <> 'byok_model' then
    return new;
  end if;

  select l.* into v_lane from public.run_lanes l
   where l.workspace_id = new.workspace_id and l.run_id = new.run_id and l.kind = 'raw'
   for update;
  if not found or v_lane.status not in ('queued','running')
     or not exists (
       select 1 from public.assessment_preflight_results p
        where p.workspace_id = new.workspace_id and p.run_id = new.run_id
          and p.is_winner and p.disposition = 'allowed'
     ) then
    raise exception 'WORK_BYOK_BASELINE_PREFLIGHT_UNAVAILABLE' using errcode = '23514';
  end if;

  insert into private.routing_jobs(
    workspace_id, plan_outbox_id, plan_decision_id, run_id, lane_id, stage_generation
  ) values (
    new.workspace_id, null, null, new.run_id, new.lane_id, 1
  ) on conflict (workspace_id, run_id, lane_id, stage_generation) do nothing
  returning routing_job_id into v_job_id;

  if v_job_id is null then
    select j.routing_job_id into v_job_id from private.routing_jobs j
     where j.workspace_id = new.workspace_id and j.run_id = new.run_id
       and j.lane_id = new.lane_id and j.stage_generation = 1
       and j.plan_outbox_id is null and j.plan_decision_id is null;
    if v_job_id is null then
      raise exception 'WORK_BYOK_BASELINE_ROUTING_JOB_CONFLICT' using errcode = '23514';
    end if;
  else
    insert into private.routing_job_events(
      workspace_id, routing_job_id, run_id, event_type, lease_fence
    ) values (new.workspace_id, v_job_id, new.run_id, 'queued', 0);
  end if;

  update public.jobs q set gate_state = 'routing'
   where q.workspace_id = new.workspace_id and q.run_id = new.run_id
     and q.lane_id = new.lane_id and q.state = 'ready' and q.gate_state = 'open';
  if not found then raise exception 'WORK_BYOK_BASELINE_ROUTING_GATE_CONFLICT' using errcode = '23514'; end if;
  return new;
end
$$;
alter function private.enqueue_work_byok_baseline_routing_job() owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.enqueue_work_byok_baseline_routing_job() to postgres;
reset role;

create trigger work_byok_baseline_routing_job_after_preflight
  after update of gate_state on public.jobs
  for each row execute function private.enqueue_work_byok_baseline_routing_job();

set local role noitra_rpc_owner;
create or replace function private.claim_routing_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job
    from private.routing_jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
    join public.jobs q on q.workspace_id = j.workspace_id and q.run_id = j.run_id and q.lane_id = j.lane_id
   where j.plan_outbox_id is not null and j.plan_decision_id is not null
     and (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and j.attempts < 2 and r.status in ('queued', 'running')
     and q.state = 'ready' and q.gate_state = 'routing'
   order by j.ready_at, j.created_at, j.routing_job_id
   limit 1 for update of j, r, q skip locked;
  if not found then return null; end if;

  update private.routing_jobs set state = 'leased', lease_owner = p_worker,
      lease_until = clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds),
      fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and routing_job_id = v_job.routing_job_id
   returning * into v_job;
  insert into private.routing_job_events(workspace_id, routing_job_id, run_id, event_type, lease_fence)
  values (v_job.workspace_id, v_job.routing_job_id, v_job.run_id, 'claimed', v_job.fence);
  return jsonb_build_object('schemaVersion', 1, 'workspaceId', v_job.workspace_id,
    'routingJobId', v_job.routing_job_id, 'planOutboxId', v_job.plan_outbox_id,
    'planDecisionId', v_job.plan_decision_id, 'runId', v_job.run_id, 'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation, 'leaseFence', v_job.fence::text,
    'attempt', v_job.attempts);
end
$$;
reset role;

create function private.claim_work_byok_baseline_routing_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job
    from private.routing_jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
    join public.run_lanes l on l.workspace_id = j.workspace_id and l.run_id = j.run_id and l.id = j.lane_id
    join public.jobs q on q.workspace_id = j.workspace_id and q.run_id = j.run_id and q.lane_id = j.lane_id
   where j.plan_outbox_id is null and j.plan_decision_id is null
     and (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and j.attempts < 2 and r.kind = 'work' and r.status in ('queued','running')
     and r.manifest->>'profile' = 'live' and r.manifest->>'billingMode' = 'provider_direct_byok'
     and r.manifest#>>'{routeSelection,kind}' = 'byok_model'
     and l.kind = 'raw' and l.status in ('queued','running')
     and q.kind = 'raw' and q.state = 'ready' and q.gate_state = 'routing'
     and exists (select 1 from public.assessment_preflight_results p
       where p.workspace_id = j.workspace_id and p.run_id = j.run_id
         and p.is_winner and p.disposition = 'allowed')
   order by j.ready_at, j.created_at, j.routing_job_id
   limit 1 for update of j, r, l, q skip locked;
  if not found then return null; end if;

  update private.routing_jobs set state = 'leased', lease_owner = p_worker,
      lease_until = clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds),
      fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and routing_job_id = v_job.routing_job_id
   returning * into v_job;
  insert into private.routing_job_events(workspace_id, routing_job_id, run_id, event_type, lease_fence)
  values (v_job.workspace_id, v_job.routing_job_id, v_job.run_id, 'claimed', v_job.fence);
  return jsonb_build_object('schemaVersion', 1, 'routeKind', 'work_byok_baseline',
    'workspaceId', v_job.workspace_id, 'routingJobId', v_job.routing_job_id,
    'runId', v_job.run_id, 'laneId', v_job.lane_id, 'stageGeneration', v_job.stage_generation,
    'leaseFence', v_job.fence::text, 'attempt', v_job.attempts);
end
$$;

alter function private.claim_routing_job(uuid, integer) owner to noitra_rpc_owner;
alter function private.claim_work_byok_baseline_routing_job(uuid, integer) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.enqueue_work_byok_baseline_routing_job()
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.claim_routing_job(uuid, integer)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
revoke all on function private.claim_work_byok_baseline_routing_job(uuid, integer)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant select, insert, update on private.routing_jobs to noitra_rpc_owner;
grant select, insert on private.routing_job_events to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.assessment_preflight_results to noitra_rpc_owner;
grant update on public.jobs to noitra_rpc_owner;
grant execute on function private.claim_routing_job(uuid, integer) to noitra_worker;
grant execute on function private.claim_work_byok_baseline_routing_job(uuid, integer) to noitra_worker;
reset role;
commit;
