-- Persist model-node retry, failure, or recovery state atomically with the
-- current lease. Ambiguous provider outcomes are never retried automatically.
begin;

grant select on public.runs, public.run_lanes, public.jobs, public.route_bound_nodes,
  public.submission_keys to noitra_rpc_owner;
grant update on public.runs, public.run_lanes, public.jobs, public.submission_keys to noitra_rpc_owner;
grant select, update on private.execution_node_jobs to noitra_rpc_owner;
grant select, insert on private.execution_node_job_events to noitra_rpc_owner;
grant select on private.execution_attempts to noitra_rpc_owner;
grant select, insert on public.run_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.finish_execution_node_outcome(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint,
  p_outcome text,p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run_id uuid;
  v_lane_id uuid;
  v_run public.runs%rowtype;
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_attempt_max smallint;
  v_next_state text;
  v_event_type text;
  v_open_lanes boolean;
  v_run_status text;
  v_seq bigint;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1
     or p_outcome not in ('known_not_sent','unknown','output_withheld','candidate_rejected','authorization_denied','preparation_failed')
     or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_EXECUTION_NODE_OUTCOME' using errcode = 'P0001';
  end if;
  select j.run_id,j.lane_id into v_run_id,v_lane_id from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id;
  if not found then raise exception 'EXECUTION_NODE_JOB_UNAVAILABLE' using errcode = 'P0001'; end if;

  select * into v_run from public.runs r where r.workspace_id=p_workspace_id and r.id=v_run_id for update;
  if not found then
    raise exception 'EXECUTION_RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.run_id<>v_run_id or v_job.lane_id<>v_lane_id
     or v_job.execution_kind<>'model' then
    raise exception 'EXECUTION_NODE_JOB_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_job.fence=p_fence and v_job.state in ('ready','failed','recovery_required')
     and exists(select 1 from private.execution_node_job_events e where e.workspace_id=p_workspace_id
       and e.execution_job_id=p_execution_job_id and e.lease_fence=p_fence
       and e.reason_code=p_reason_code
       and e.event_type in ('ready','failed','recovery_required')) then
    return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
      'state',v_job.state,'replayed',true);
  end if;
  if v_run.status not in ('queued','running') or v_job.state<>'leased'
     or v_job.lease_owner<>p_worker or v_job.fence<>p_fence
     or v_job.lease_until<=clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  if p_outcome='preparation_failed' then
    if exists(select 1 from private.execution_attempts a where a.workspace_id=p_workspace_id
      and a.route_binding_id=v_job.route_binding_id and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
      and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
      and a.worker_id=p_worker and a.lease_fence=p_fence) then
      raise exception 'EXECUTION_PREPARATION_OUTCOME_MISMATCH' using errcode = '23514';
    end if;
  else
    select * into v_attempt from private.execution_attempts a
     where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
       and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
       and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
       and a.worker_id=p_worker and a.lease_fence=p_fence
     order by a.attempt_ordinal desc limit 1;
    if not found then raise exception 'EXECUTION_ATTEMPT_OUTCOME_UNAVAILABLE' using errcode = '23514'; end if;
    if p_outcome='known_not_sent' and v_attempt.dispatch_state<>'known_not_sent' then
      raise exception 'EXECUTION_ATTEMPT_NOT_PROVEN_UNSENT' using errcode = '23514';
    elsif p_outcome='unknown' and v_attempt.dispatch_state not in ('unknown','send_permitted','acceptance_observed') then
      raise exception 'EXECUTION_ATTEMPT_UNKNOWN_STATE_MISMATCH' using errcode = '23514';
    elsif p_outcome='output_withheld' and (v_attempt.dispatch_state<>'finished'
      or v_attempt.candidate_manifest is not null) then
      raise exception 'EXECUTION_ATTEMPT_WITHHELD_STATE_MISMATCH' using errcode = '23514';
    elsif p_outcome='candidate_rejected' and (v_attempt.dispatch_state<>'finished'
      or v_attempt.candidate_manifest is null) then
      raise exception 'EXECUTION_ATTEMPT_CANDIDATE_REJECTION_MISMATCH' using errcode = '23514';
    elsif p_outcome='authorization_denied' and v_attempt.dispatch_state not in ('prepared','send_permitted') then
      raise exception 'EXECUTION_ATTEMPT_AUTHORIZATION_STATE_MISMATCH' using errcode = '23514';
    end if;
  end if;

  if not exists(select 1 from public.run_lanes l where l.workspace_id=p_workspace_id
       and l.run_id=v_job.run_id and l.id=v_job.lane_id and l.status in ('queued','running'))
     or exists(select 1 from public.route_binding_invalidation_events x
       where x.workspace_id=p_workspace_id and x.route_binding_id=v_job.route_binding_id
         and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id
         and x.stage_generation=v_job.stage_generation) then
    raise exception 'EXECUTION_NODE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  if p_outcome='known_not_sent' then
    select n.attempt_max into v_attempt_max from public.route_bound_nodes n
     where n.workspace_id=p_workspace_id and n.route_binding_id=v_job.route_binding_id
       and n.run_id=v_job.run_id and n.lane_id=v_job.lane_id
       and n.stage_generation=v_job.stage_generation and n.node_id=v_job.node_id;
    if v_job.attempts<5 and v_attempt.attempt_ordinal<v_attempt_max
       and exists(select 1 from public.route_bound_nodes n where n.workspace_id=p_workspace_id
         and n.route_binding_id=v_job.route_binding_id and n.run_id=v_job.run_id
         and n.lane_id=v_job.lane_id and n.stage_generation=v_job.stage_generation
         and n.node_id=v_job.node_id and n.deadline_at>clock_timestamp()) then
      update private.execution_node_jobs set state='ready',lease_owner=null,lease_until=null,
        reason_code=p_reason_code,ready_at=clock_timestamp()
       where workspace_id=p_workspace_id and execution_job_id=p_execution_job_id
         and state='leased' and lease_owner=p_worker and fence=p_fence;
      if not found then raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001'; end if;
      insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
        run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
      values(p_workspace_id,p_execution_job_id,v_job.route_binding_id,v_job.run_id,v_job.lane_id,
        v_job.stage_generation,v_job.node_id,'ready',p_fence,p_reason_code);
      return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
        'state','ready','replayed',false);
    end if;
  end if;

  v_next_state := case when p_outcome in ('unknown','authorization_denied')
    then 'recovery_required' else 'failed' end;
  v_event_type := case when v_next_state='recovery_required' then 'recovery_required' else 'failed' end;
  update private.execution_node_jobs set state=v_next_state,lease_owner=null,lease_until=null,
    reason_code=p_reason_code,finished_at=clock_timestamp()
   where workspace_id=p_workspace_id and execution_job_id=p_execution_job_id
     and state='leased' and lease_owner=p_worker and fence=p_fence;
  if not found then raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001'; end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
  values(p_workspace_id,p_execution_job_id,v_job.route_binding_id,v_job.run_id,v_job.lane_id,
    v_job.stage_generation,v_job.node_id,v_event_type,p_fence,p_reason_code);

  update public.jobs set state='failed',gate_state='blocked',lease_owner=null,lease_until=null
   where workspace_id=p_workspace_id and run_id=v_job.run_id and lane_id=v_job.lane_id
     and state in ('ready','leased') and gate_state='execution';
  if not found then raise exception 'EXECUTION_STAGE_UNAVAILABLE' using errcode = 'P0001'; end if;
  update public.run_lanes set status='failed' where workspace_id=p_workspace_id
    and run_id=v_job.run_id and id=v_job.lane_id and status in ('queued','running');
  if not found then raise exception 'EXECUTION_LANE_UNAVAILABLE' using errcode = 'P0001'; end if;
  select exists(select 1 from public.run_lanes l where l.workspace_id=p_workspace_id
    and l.run_id=v_job.run_id and l.status in ('queued','running')) into v_open_lanes;
  v_run_status := case when v_open_lanes then 'running' else 'incomplete' end;
  update public.runs set status=v_run_status,status_version=status_version+1,updated_at=clock_timestamp()
   where workspace_id=p_workspace_id and id=v_job.run_id;
  select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
   where e.workspace_id=p_workspace_id and e.run_id=v_job.run_id;
  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace_id,v_job.run_id,v_seq,'ExecutionFailed',jsonb_build_object(
    'schemaVersion',1,'runId',v_job.run_id,'seq',v_seq,'laneId',v_job.lane_id,
    'stage','execution',
    'stageDisposition',case when v_next_state='recovery_required' then 'recovery_required' else 'failed' end,
    'reasonCategory',p_reason_code));
  if not v_open_lanes then
    insert into public.run_events(workspace_id,run_id,seq,kind,payload)
    values(p_workspace_id,v_job.run_id,v_seq+1,'RunTerminal',jsonb_build_object(
      'status','incomplete','profile',v_run.manifest->>'profile'));
    update public.submission_keys set retain_until=clock_timestamp()+interval '7 days'
     where workspace_id=p_workspace_id and run_id=v_job.run_id;
  end if;
  -- Budget holds remain intact until usage and unknown outcomes are reconciled.
  return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
    'state',v_next_state,'replayed',false);
end
$$;

alter function private.finish_execution_node_outcome(uuid,uuid,uuid,bigint,text,text) owner to noitra_rpc_owner;
revoke all on function private.finish_execution_node_outcome(uuid,uuid,uuid,bigint,text,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.finish_execution_node_outcome(uuid,uuid,uuid,bigint,text,text) to noitra_worker;
reset role;
commit;
