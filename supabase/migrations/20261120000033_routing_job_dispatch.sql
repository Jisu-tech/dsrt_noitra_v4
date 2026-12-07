-- N4-07 durable routing queue and fenced plan-handoff reader.
-- Authored proposal only; bind/allocation commands are specified separately and remain unimplemented.

create table private.routing_jobs (
  workspace_id uuid not null,
  routing_job_id uuid not null default gen_random_uuid(),
  plan_outbox_id uuid not null,
  plan_decision_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  state text not null default 'ready' check (state in ('ready', 'leased', 'bound', 'blocked', 'failed', 'cancelled')),
  ready_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  fence bigint not null default 0 check (fence >= 0),
  attempts smallint not null default 0 check (attempts between 0 and 2),
  route_decision_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  primary key (workspace_id, routing_job_id),
  unique (workspace_id, plan_outbox_id),
  unique (workspace_id, run_id, lane_id, stage_generation),
  foreign key (workspace_id, plan_outbox_id)
    references private.route_handoff_outbox(workspace_id, outbox_id) on delete restrict,
  foreign key (workspace_id, plan_decision_id)
    references private.plan_decisions(workspace_id, decision_id) on delete restrict,
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  foreign key (workspace_id, route_decision_id)
    references public.route_decisions(workspace_id, route_decision_id) on delete restrict,
  check ((state = 'leased' and lease_owner is not null and lease_until is not null and finished_at is null)
      or (state = 'ready' and lease_owner is null and lease_until is null and finished_at is null)
      or (state in ('bound', 'blocked', 'failed', 'cancelled') and lease_owner is null and lease_until is null and finished_at is not null)),
  check ((state in ('bound', 'blocked') and route_decision_id is not null) or state not in ('bound', 'blocked'))
);
create index routing_jobs_ready on private.routing_jobs(ready_at, created_at, routing_job_id) where state = 'ready';
create index routing_jobs_expired_lease on private.routing_jobs(lease_until, created_at, routing_job_id) where state = 'leased';

create table private.routing_job_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  routing_job_id uuid not null,
  run_id uuid not null,
  event_type text not null check (event_type in ('queued', 'claimed', 'retry_scheduled', 'decision_saved', 'bound', 'blocked', 'failed', 'cancelled')),
  lease_fence bigint not null check (lease_fence >= 0),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  foreign key (workspace_id, routing_job_id) references private.routing_jobs(workspace_id, routing_job_id) on delete restrict,
  foreign key (workspace_id, run_id) references public.runs(workspace_id, id) on delete restrict
);
create index routing_job_events_job on private.routing_job_events(workspace_id, routing_job_id, created_at, event_id);

create table private.route_execution_outbox (
  workspace_id uuid not null,
  outbox_id uuid not null default gen_random_uuid(),
  routing_job_id uuid not null,
  route_binding_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null,
  binding_digest text not null check (binding_digest ~ '^[0-9a-f]{64}$'),
  event_type text not null check (event_type = 'route_bound'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, outbox_id),
  unique (workspace_id, route_binding_id),
  foreign key (workspace_id, routing_job_id) references private.routing_jobs(workspace_id, routing_job_id) on delete restrict,
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation)
    references public.route_bindings(workspace_id, route_binding_id, run_id, lane_id, stage_generation) on delete restrict
);

create function private.reject_routing_command_event_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;

create function private.queue_routing_job_from_plan_handoff()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_job_id uuid;
begin
  insert into private.routing_jobs(workspace_id, plan_outbox_id, plan_decision_id, run_id, lane_id, stage_generation)
  values (new.workspace_id, new.outbox_id, new.decision_id, new.run_id, new.lane_id, new.stage_generation)
  returning routing_job_id into v_job_id;
  insert into private.routing_job_events(workspace_id, routing_job_id, run_id, event_type, lease_fence)
  values (new.workspace_id, v_job_id, new.run_id, 'queued', 0);
  return new;
end
$$;

create trigger route_job_from_plan_handoff after insert on private.route_handoff_outbox
  for each row execute function private.queue_routing_job_from_plan_handoff();
create trigger routing_job_events_append_only before update or delete on private.routing_job_events
  for each row execute function private.reject_routing_command_event_change();
create trigger route_execution_outbox_append_only before update or delete on private.route_execution_outbox
  for each row execute function private.reject_routing_command_event_change();

create function private.claim_routing_job(p_worker uuid, p_lease_seconds integer)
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
  where (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
    and j.attempts < 2 and r.status in ('queued', 'running')
    and q.state = 'ready' and q.gate_state = 'routing'
  order by j.ready_at, j.created_at, j.routing_job_id
  limit 1 for update of j, r, q skip locked;
  if not found then return null; end if;

  update private.routing_jobs
  set state = 'leased', lease_owner = p_worker,
      lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
      fence = fence + 1, attempts = attempts + 1
  where workspace_id = v_job.workspace_id and routing_job_id = v_job.routing_job_id
  returning * into v_job;
  insert into private.routing_job_events(workspace_id, routing_job_id, run_id, event_type, lease_fence)
  values (v_job.workspace_id, v_job.routing_job_id, v_job.run_id, 'claimed', v_job.fence);

  return jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', v_job.workspace_id,
    'routingJobId', v_job.routing_job_id,
    'planOutboxId', v_job.plan_outbox_id,
    'planDecisionId', v_job.plan_decision_id,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation,
    'leaseFence', v_job.fence::text,
    'attempt', v_job.attempts
  );
end
$$;

alter table private.routing_jobs enable row level security;
alter table private.routing_job_events enable row level security;
alter table private.route_execution_outbox enable row level security;
revoke all on private.routing_jobs, private.routing_job_events, private.route_execution_outbox
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.reject_routing_command_event_change() from public, anon, authenticated;
revoke all on function private.queue_routing_job_from_plan_handoff() from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.claim_routing_job(uuid, integer) from public, anon, authenticated;
alter function private.reject_routing_command_event_change() owner to noitra_rpc_owner;
alter function private.queue_routing_job_from_plan_handoff() owner to noitra_rpc_owner;
alter function private.claim_routing_job(uuid, integer) owner to noitra_rpc_owner;
grant select, insert, update on private.routing_jobs to noitra_rpc_owner;
grant select, insert on private.routing_job_events, private.route_execution_outbox to noitra_rpc_owner;
grant select, update on public.jobs to noitra_rpc_owner;
grant select on public.runs, public.run_lanes to noitra_rpc_owner;
grant select on private.route_handoff_outbox, private.plan_decisions, private.plan_candidates,
  private.plan_node_specs, private.plan_final_contract_refs, private.plan_mandatory_gates to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.claim_routing_job(uuid, integer) to noitra_worker;
reset role;
