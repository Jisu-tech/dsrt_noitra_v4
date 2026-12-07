-- Request cancellation of active sibling nodes without clearing their leases.
-- Each worker must stop provider I/O and acknowledge its persisted effect state;
-- abandoned workers fall through to the expired-lease recovery path.
begin;

alter table private.execution_node_job_events
  drop constraint execution_node_job_events_event_type_check;
alter table private.execution_node_job_events
  add constraint execution_node_job_events_event_type_check
  check (event_type in (
    'queued','ready','claimed','lease_renewed','succeeded','failed','blocked','cancelled',
    'recovery_required','cancel_requested'
  ));
create unique index execution_node_cancel_request_once
  on private.execution_node_job_events(workspace_id,execution_job_id,lease_fence)
  where event_type='cancel_requested';

grant select on private.execution_node_jobs,private.execution_attempts to noitra_rpc_owner;
grant select on public.runs to noitra_rpc_owner;
grant update on private.execution_node_jobs to noitra_rpc_owner;
grant select,insert on private.execution_node_job_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.request_execution_lane_sibling_cancellation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status not in ('failed','cancelled') or old.status is not distinct from new.status then
    return new;
  end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
  select j.workspace_id,j.execution_job_id,j.route_binding_id,j.run_id,j.lane_id,
    j.stage_generation,j.node_id,'cancel_requested',j.fence,'LANE_TERMINALIZED'
    from private.execution_node_jobs j
   where j.workspace_id=new.workspace_id and j.run_id=new.run_id and j.lane_id=new.id
     and j.state='leased'
  on conflict (workspace_id,execution_job_id,lease_fence)
    where event_type='cancel_requested' do nothing;
  with blocked as (
    update private.execution_node_jobs j
       set state='blocked',lease_owner=null,lease_until=null,
           reason_code='LANE_TERMINALIZED',finished_at=clock_timestamp()
     where j.workspace_id=new.workspace_id and j.run_id=new.run_id and j.lane_id=new.id
       and j.state in ('waiting','ready')
     returning j.workspace_id,j.execution_job_id,j.route_binding_id,j.run_id,j.lane_id,
       j.stage_generation,j.node_id,j.fence
  )
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
  select workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,
    node_id,'blocked',fence,'LANE_TERMINALIZED' from blocked;
  return new;
end
$$;
grant execute on function private.request_execution_lane_sibling_cancellation() to postgres;
reset role;

create trigger request_execution_lane_sibling_cancellation
  after update of status on public.run_lanes
  for each row execute function private.request_execution_lane_sibling_cancellation();

set local role noitra_rpc_owner;
create function private.read_execution_node_cancellation_v1(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_reason text; v_requested boolean;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence<1 then
    raise exception 'INVALID_EXECUTION_CANCELLATION_READ' using errcode = 'P0001';
  end if;
  if not exists(select 1 from private.execution_node_jobs j
      where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id
        and j.state='leased' and j.lease_owner=p_worker and j.fence=p_fence
        and j.lease_until>clock_timestamp()) then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  select e.reason_code into v_reason from private.execution_node_job_events e
   where e.workspace_id=p_workspace_id and e.execution_job_id=p_execution_job_id
     and e.lease_fence=p_fence and e.event_type='cancel_requested'
   limit 1;
  v_requested := found;
  return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
    'leaseFence',p_fence::text,'cancellationRequested',v_requested,
    'reasonCode',case when v_requested then v_reason else null end);
end
$$;

create function private.acknowledge_execution_node_cancellation_v1(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_has_attempt boolean;
  v_next_state text;
  v_reason text := 'LANE_TERMINALIZED';
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence<1 then
    raise exception 'INVALID_EXECUTION_CANCELLATION_ACK' using errcode = 'P0001';
  end if;
  select r.* into v_run from public.runs r
   where r.workspace_id=p_workspace_id and r.id=(
     select j.run_id from private.execution_node_jobs j
      where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id)
   for update;
  if not found then raise exception 'EXECUTION_RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>p_worker
     or v_job.fence<>p_fence or v_job.lease_until<=clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists(select 1 from private.execution_node_job_events e
      where e.workspace_id=p_workspace_id and e.execution_job_id=p_execution_job_id
        and e.lease_fence=p_fence and e.event_type='cancel_requested') then
    raise exception 'EXECUTION_NODE_CANCELLATION_NOT_REQUESTED' using errcode = 'P0001';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
     and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
     and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
     and a.worker_id=p_worker and a.lease_fence=p_fence
   order by a.attempt_ordinal desc limit 1;
  v_has_attempt := found;
  v_next_state := case when v_has_attempt and v_attempt.dispatch_state in
    ('send_permitted','acceptance_observed','unknown') then 'recovery_required' else 'cancelled' end;
  update private.execution_node_jobs set state=v_next_state,lease_owner=null,lease_until=null,
    reason_code=v_reason,finished_at=clock_timestamp()
   where workspace_id=p_workspace_id and execution_job_id=p_execution_job_id
     and state='leased' and lease_owner=p_worker and fence=p_fence;
  if not found then raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001'; end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
  values(p_workspace_id,p_execution_job_id,v_job.route_binding_id,v_job.run_id,v_job.lane_id,
    v_job.stage_generation,v_job.node_id,v_next_state,p_fence,v_reason);
  return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
    'state',v_next_state,'dispatchState',case when v_has_attempt then v_attempt.dispatch_state else null end,
    'budgetHoldPreserved',true);
end
$$;

revoke all on function private.read_execution_node_cancellation_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
revoke all on function private.acknowledge_execution_node_cancellation_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_execution_node_cancellation_v1(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.acknowledge_execution_node_cancellation_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
