-- Terminally close an exhausted route-search lease without leaving its lane or hold open.
begin;

create function private.fail_routing_job(
  p_worker uuid, p_workspace_id uuid, p_routing_job_id uuid, p_fence bigint, p_reason text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
  v_run public.runs%rowtype;
  v_reservation record;
  v_open_lanes boolean;
  v_run_status text;
  v_seq bigint;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_fence is null or p_fence < 1
     or p_reason is distinct from 'ROUTING_PROCESSING_EXHAUSTED' then
    raise exception 'INVALID_ROUTING_FAILURE' using errcode = 'P0001';
  end if;

  select * into v_job from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for update;
  if not found then raise exception 'ROUTING_JOB_UNAVAILABLE' using errcode = 'P0001'; end if;

  if v_job.state = 'failed' and v_job.fence = p_fence and v_job.route_decision_id is null
     and exists (
       select 1 from private.routing_job_events e
        where e.workspace_id = p_workspace_id and e.routing_job_id = p_routing_job_id
          and e.lease_fence = p_fence and e.event_type = 'failed'
          and e.reason_code = p_reason
     ) then
    return jsonb_build_object('schemaVersion',1,'routingJobId',p_routing_job_id,
      'state','failed','replayed',true);
  end if;

  if v_job.state <> 'leased' or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.attempts < 2
     or v_job.route_decision_id is not null then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = v_job.run_id for update;
  if not found or v_run.status not in ('queued','running') then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.run_lanes l where l.workspace_id = p_workspace_id
      and l.run_id = v_job.run_id and l.id = v_job.lane_id and l.status in ('queued','running')
  ) then raise exception 'LANE_UNAVAILABLE' using errcode = 'P0001'; end if;

  update public.jobs set state = 'failed', gate_state = 'blocked', lease_owner = null, lease_until = null
   where workspace_id = p_workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
     and state in ('ready','leased') and gate_state = 'routing';
  if not found then raise exception 'ROUTING_GATE_UNAVAILABLE' using errcode = 'P0001'; end if;

  update public.run_lanes set status = 'failed'
   where workspace_id = p_workspace_id and run_id = v_job.run_id and id = v_job.lane_id
     and status in ('queued','running');
  if not found then raise exception 'LANE_UNAVAILABLE' using errcode = 'P0001'; end if;

  for v_reservation in
    select r.idempotency_key, r.budget_account_id, r.reserved_units
      from public.reservations r
     where r.workspace_id = p_workspace_id and r.run_id = v_job.run_id
       and r.lane_id = v_job.lane_id and r.state = 'held'
     order by r.budget_account_id, r.idempotency_key
     for update
  loop
    update public.reservations set state = 'released', settled_units = 0, settled_at = clock_timestamp()
     where workspace_id = p_workspace_id and idempotency_key = v_reservation.idempotency_key and state = 'held';
    if not found then raise exception 'RESERVATION_STATE_CHANGED' using errcode = 'P0001'; end if;
    update public.budget_accounts set held_units = held_units - v_reservation.reserved_units,
      revision = revision + 1
     where workspace_id = p_workspace_id and id = v_reservation.budget_account_id
       and held_units >= v_reservation.reserved_units;
    if not found then raise exception 'BUDGET_RELEASE_INCONSISTENT' using errcode = 'P0001'; end if;
  end loop;

  update private.routing_jobs set state = 'failed', lease_owner = null, lease_until = null,
    finished_at = clock_timestamp()
   where workspace_id = p_workspace_id and routing_job_id = p_routing_job_id
     and state = 'leased' and lease_owner = p_worker and fence = p_fence
     and route_decision_id is null;
  if not found then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;

  select exists (
    select 1 from public.run_lanes l where l.workspace_id = p_workspace_id
      and l.run_id = v_job.run_id and l.status in ('queued','running')
  ) into v_open_lanes;
  v_run_status := case when v_open_lanes then 'running' else 'incomplete' end;
  update public.runs set status = v_run_status, status_version = status_version + 1,
    updated_at = clock_timestamp()
   where workspace_id = p_workspace_id and id = v_job.run_id;

  select coalesce(max(e.seq),0) + 1 into v_seq from public.run_events e
   where e.workspace_id = p_workspace_id and e.run_id = v_job.run_id;
  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values (p_workspace_id,v_job.run_id,v_seq,'RouteSelectionFailed',jsonb_build_object(
    'schemaVersion',1,'runId',v_job.run_id,'seq',v_seq,'laneId',v_job.lane_id,
    'stageDisposition','failed','reasonCategory',p_reason
  ));
  if not v_open_lanes then
    insert into public.run_events(workspace_id,run_id,seq,kind,payload)
    values (p_workspace_id,v_job.run_id,v_seq+1,'RunTerminal',jsonb_build_object(
      'status','incomplete','profile',v_run.manifest->>'profile'
    ));
    update public.submission_keys set retain_until = clock_timestamp() + interval '7 days'
     where workspace_id = p_workspace_id and run_id = v_job.run_id;
  end if;

  insert into private.routing_job_events(
    workspace_id,routing_job_id,run_id,event_type,lease_fence,reason_code
  ) values (p_workspace_id,p_routing_job_id,v_job.run_id,'failed',p_fence,p_reason);

  return jsonb_build_object('schemaVersion',1,'routingJobId',p_routing_job_id,
    'state','failed','replayed',false);
end
$$;

alter function private.fail_routing_job(uuid,uuid,uuid,bigint,text) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.fail_routing_job(uuid,uuid,uuid,bigint,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant select,update on private.routing_jobs to noitra_rpc_owner;
grant select,insert on private.routing_job_events to noitra_rpc_owner;
grant select,update on public.jobs,public.run_lanes,public.runs,public.reservations,
  public.budget_accounts,public.submission_keys to noitra_rpc_owner;
grant select,insert on public.run_events to noitra_rpc_owner;
grant execute on function private.fail_routing_job(uuid,uuid,uuid,bigint,text) to noitra_worker;

commit;
