-- Close the execution lane/run when dependent-node route authorization reaches
-- a terminal failure. The lane trigger requests cancellation from leased
-- siblings; their workers retain leases until provider outcomes are settled.
begin;

grant select, update on private.execution_node_route_jobs,private.execution_node_jobs to noitra_rpc_owner;
grant select, update on public.runs,public.run_lanes,public.jobs,public.submission_keys to noitra_rpc_owner;
grant select, insert on private.execution_node_route_job_events,private.execution_node_job_events,public.run_events
  to noitra_rpc_owner;
set local role noitra_rpc_owner;

create or replace function private.recover_expired_execution_node_route_jobs_v1(p_batch_size integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_count integer;
  v_terminal record;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_node private.execution_node_jobs%rowtype;
  v_reason text;
  v_open_lanes boolean;
  v_run_status text;
  v_seq bigint;
begin
  if p_batch_size not between 1 and 100 then raise exception 'INVALID_BATCH_SIZE' using errcode='P0001'; end if;
  with expired as (
    select r.workspace_id,r.route_job_id,r.run_id,r.fence,r.attempts,j.state as node_state
      from private.execution_node_route_jobs r
      join private.execution_node_jobs j on j.workspace_id=r.workspace_id and j.execution_job_id=r.execution_job_id
     where r.state='leased' and r.lease_until<=clock_timestamp()
     order by r.lease_until,r.created_at,r.route_job_id limit p_batch_size for update of r skip locked
  ), changed as (
    update private.execution_node_route_jobs r set
      state=case when e.node_state='ready' and e.attempts<5 then 'ready' else 'recovery_required' end,
      lease_owner=null,lease_until=null,
      reason_code=case when e.node_state='ready' and e.attempts<5 then 'ROUTE_WORKER_LEASE_EXPIRED' else 'ROUTE_WORKER_RECOVERY_EXHAUSTED' end,
      finished_at=case when e.node_state='ready' and e.attempts<5 then null else clock_timestamp() end
      from expired e where r.workspace_id=e.workspace_id and r.route_job_id=e.route_job_id
      returning r.workspace_id,r.route_job_id,r.run_id,r.fence,r.state,r.reason_code
  )
  insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence,reason_code)
  select workspace_id,route_job_id,run_id,
    case when state='ready' then 'retry_scheduled' else 'recovery_required' end,fence,reason_code from changed;
  get diagnostics v_count=row_count;

  -- Also terminalize route jobs already marked recovery_required by the claim
  -- deadline check. Run-first locks match the execution terminal outcome order.
  for v_terminal in
    select r.workspace_id,r.route_job_id,r.execution_job_id,r.run_id,r.lane_id,r.reason_code
      from private.execution_node_route_jobs r
      join private.execution_node_jobs j on j.workspace_id=r.workspace_id and j.execution_job_id=r.execution_job_id
     where r.state='recovery_required' and j.state='ready'
     order by r.finished_at,r.created_at,r.route_job_id
     limit greatest(p_batch_size-v_count,0)
  loop
    select * into v_run from public.runs r
     where r.workspace_id=v_terminal.workspace_id and r.id=v_terminal.run_id for update skip locked;
    if not found then continue; end if;
    select * into v_lane from public.run_lanes l
     where l.workspace_id=v_terminal.workspace_id and l.run_id=v_terminal.run_id and l.id=v_terminal.lane_id
     for update skip locked;
    if not found or v_lane.status not in ('queued','running') then continue; end if;
    select * into v_node from private.execution_node_jobs j
     where j.workspace_id=v_terminal.workspace_id and j.execution_job_id=v_terminal.execution_job_id
     for update skip locked;
    if not found or v_node.state<>'ready' then continue; end if;

    v_reason := coalesce(v_terminal.reason_code,'NODE_ROUTE_AUTHORIZATION_FAILED');
    if v_reason !~ '^[A-Z][A-Z0-9_]{0,63}$' then v_reason := 'NODE_ROUTE_AUTHORIZATION_FAILED'; end if;
    update private.execution_node_jobs set state='failed',lease_owner=null,lease_until=null,
      reason_code=v_reason,finished_at=clock_timestamp()
     where workspace_id=v_terminal.workspace_id and execution_job_id=v_terminal.execution_job_id and state='ready';
    if not found then continue; end if;
    insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
      run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
    values(v_node.workspace_id,v_node.execution_job_id,v_node.route_binding_id,v_node.run_id,
      v_node.lane_id,v_node.stage_generation,v_node.node_id,'failed',v_node.fence,v_reason);

    update public.jobs set state='failed',gate_state='blocked',lease_owner=null,lease_until=null
     where workspace_id=v_terminal.workspace_id and run_id=v_terminal.run_id and lane_id=v_terminal.lane_id
       and state in ('ready','leased') and gate_state='execution';
    if not found then raise exception 'EXECUTION_STAGE_UNAVAILABLE' using errcode='P0001'; end if;
    update public.run_lanes set status='failed'
     where workspace_id=v_terminal.workspace_id and run_id=v_terminal.run_id and id=v_terminal.lane_id
       and status in ('queued','running');
    if not found then continue; end if;

    select exists(select 1 from public.run_lanes l where l.workspace_id=v_terminal.workspace_id
      and l.run_id=v_terminal.run_id and l.status in ('queued','running')) into v_open_lanes;
    v_run_status := case when v_open_lanes then 'running' else 'incomplete' end;
    update public.runs set status=v_run_status,status_version=status_version+1,updated_at=clock_timestamp()
     where workspace_id=v_terminal.workspace_id and id=v_terminal.run_id and status in ('queued','running');
    select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
     where e.workspace_id=v_terminal.workspace_id and e.run_id=v_terminal.run_id;
    insert into public.run_events(workspace_id,run_id,seq,kind,payload)
    values(v_terminal.workspace_id,v_terminal.run_id,v_seq,'ExecutionFailed',jsonb_build_object(
      'schemaVersion',1,'runId',v_terminal.run_id,'seq',v_seq,'laneId',v_terminal.lane_id,
      'stage','execution','stageDisposition','failed','reasonCategory',v_reason));
    if not v_open_lanes then
      insert into public.run_events(workspace_id,run_id,seq,kind,payload)
      values(v_terminal.workspace_id,v_terminal.run_id,v_seq+1,'RunTerminal',jsonb_build_object(
        'status','incomplete','profile',v_run.manifest->>'profile'));
      update public.submission_keys set retain_until=clock_timestamp()+interval '7 days'
       where workspace_id=v_terminal.workspace_id and run_id=v_terminal.run_id;
    end if;
    v_count := v_count+1;
  end loop;
  return v_count;
end
$$;

alter function private.recover_expired_execution_node_route_jobs_v1(integer) owner to noitra_rpc_owner;
revoke all on function private.recover_expired_execution_node_route_jobs_v1(integer)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.recover_expired_execution_node_route_jobs_v1(integer) to noitra_worker;
reset role;
commit;
