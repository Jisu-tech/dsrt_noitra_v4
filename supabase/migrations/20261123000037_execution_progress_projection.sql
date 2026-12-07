-- Append bounded, content-free execution activity to the public run ledger.
-- Provider output progress is recomputed from persisted byte-length receipts;
-- no prompts, provider frames, candidate bytes, reasoning, or credentials leave.
begin;

grant select on public.runs, public.run_events, private.execution_node_jobs,
  private.execution_attempts, private.execution_attempt_observations to noitra_rpc_owner;
grant insert on public.run_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.append_execution_node_progress(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint,p_phase text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_job private.execution_node_jobs%rowtype;
  v_event_kind text;
  v_seq bigint;
  v_existing_seq bigint;
  v_attempt_id uuid;
  v_bytes_received bigint;
  v_observation_seq integer;
  v_progress_event_count integer;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 or p_phase is null
     or p_phase not in ('started','provider_opened','output_progress','response_captured') then
    raise exception 'INVALID_EXECUTION_PROGRESS_REQUEST' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id=p_workspace_id
     and r.id=(select j.run_id from private.execution_node_jobs j
       where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id)
   for update;
  if not found then raise exception 'EXECUTION_RUN_UNAVAILABLE' using errcode = 'P0001'; end if;

  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id
   for update;
  if not found or v_job.run_id<>v_run.id or v_job.execution_kind<>'model' or v_job.fence<>p_fence then
    raise exception 'EXECUTION_NODE_PROGRESS_SCOPE_MISMATCH' using errcode = 'P0001';
  end if;

  v_event_kind := case p_phase when 'started' then 'ExecutionNodeStarted'
    when 'provider_opened' then 'ExecutionModelStreaming'
    when 'output_progress' then 'ExecutionModelProgress' else 'ExecutionNodeCompleted' end;
  if p_phase='output_progress' then
    select a.attempt_id into v_attempt_id from private.execution_attempts a
     where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
       and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
       and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
       and a.worker_id=p_worker and a.lease_fence=p_fence
     order by a.attempt_ordinal desc limit 1;
    if not found then raise exception 'EXECUTION_ATTEMPT_PROGRESS_UNAVAILABLE' using errcode = '23514'; end if;
    select coalesce(sum((o.metadata#>>'{frame,textByteLength}')::bigint)
        filter (where o.frame_kind='delta'),0),max(o.observation_seq)
      into v_bytes_received,v_observation_seq from private.execution_attempt_observations o
     where o.workspace_id=p_workspace_id and o.attempt_id=v_attempt_id;
    if v_bytes_received=0 or v_observation_seq is null then
      return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
        'phase',p_phase,'eventSequence',null,'replayed',false,'published',false);
    end if;
    if v_bytes_received>2097152 then
      raise exception 'EXECUTION_PROGRESS_BYTE_TOTAL_INVALID' using errcode = '23514';
    end if;
    select (e.payload->>'seq')::bigint into v_existing_seq from public.run_events e
     where e.workspace_id=p_workspace_id and e.run_id=v_run.id and e.kind=v_event_kind
       and e.payload->>'executionJobId'=p_execution_job_id::text
       and e.payload->>'leaseFence'=p_fence::text
       and e.payload->>'observationSequence'=v_observation_seq::text
     limit 1;
    if found then
      return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
        'phase',p_phase,'eventSequence',v_existing_seq::text,'replayed',true,'published',true);
    end if;
    select count(*)::integer into v_progress_event_count from public.run_events e
     where e.workspace_id=p_workspace_id and e.run_id=v_run.id and e.kind=v_event_kind
       and e.payload->>'executionJobId'=p_execution_job_id::text
       and e.payload->>'leaseFence'=p_fence::text;
    if v_progress_event_count>=64 then
      return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
        'phase',p_phase,'eventSequence',null,'replayed',false,'published',false);
    end if;
  else
    select (e.payload->>'seq')::bigint into v_existing_seq from public.run_events e
     where e.workspace_id=p_workspace_id and e.run_id=v_run.id and e.kind=v_event_kind
       and e.payload->>'executionJobId'=p_execution_job_id::text
       and e.payload->>'leaseFence'=p_fence::text
     limit 1;
    if found then
      return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
        'phase',p_phase,'eventSequence',v_existing_seq::text,'replayed',true,'published',true);
    end if;
  end if;

  if v_run.status not in ('queued','running') then
    raise exception 'EXECUTION_RUN_NOT_ACTIVE' using errcode = 'P0001';
  end if;
  if p_phase in ('started','provider_opened','output_progress') then
    if v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.lease_until<=clock_timestamp() then
      raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
    end if;
    if p_phase='provider_opened' and not exists (
      select 1 from private.execution_attempts a
      join private.execution_attempt_observations o on o.workspace_id=a.workspace_id and o.attempt_id=a.attempt_id
       where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
         and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
         and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
         and a.worker_id=p_worker and a.lease_fence=p_fence and o.frame_kind='opened'
    ) then
      raise exception 'EXECUTION_PROVIDER_OPEN_EVENT_UNAVAILABLE' using errcode = '23514';
    end if;
    if p_phase='output_progress' and not exists (
      select 1 from private.execution_attempts a
       where a.workspace_id=p_workspace_id and a.attempt_id=v_attempt_id
         and a.worker_id=p_worker and a.lease_fence=p_fence
         and a.dispatch_state in ('acceptance_observed','send_permitted')
    ) then
      raise exception 'EXECUTION_OUTPUT_PROGRESS_STATE_MISMATCH' using errcode = '23514';
    end if;
  else
    if v_job.state<>'succeeded' or exists (
      select 1 from private.execution_attempts a where a.workspace_id=p_workspace_id
        and a.route_binding_id=v_job.route_binding_id and a.run_id=v_job.run_id
        and a.lane_id=v_job.lane_id and a.stage_generation=v_job.stage_generation
        and a.node_id=v_job.node_id and a.worker_id=p_worker and a.lease_fence=p_fence
        and a.dispatch_state='finished' and a.content_state='candidate_ready'
        and a.candidate_manifest is not null and a.provider_identity_drift is false
    ) is not true then
      raise exception 'EXECUTION_RESPONSE_NOT_CONFIRMED' using errcode = '23514';
    end if;
  end if;

  select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
   where e.workspace_id=p_workspace_id and e.run_id=v_run.id;
  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace_id,v_run.id,v_seq,v_event_kind,jsonb_build_object(
    'schemaVersion',1,'runId',v_run.id,'seq',v_seq,'laneId',v_job.lane_id,
    'stage','execution','stageDisposition',case when p_phase in ('provider_opened','output_progress')
      then 'streaming' else p_phase end,
    'reasonCategory',null,
    'executionJobId',p_execution_job_id,'leaseFence',p_fence::text)
    || case when p_phase='output_progress' then jsonb_build_object(
      'bytesReceived',v_bytes_received,'observationSequence',v_observation_seq) else '{}'::jsonb end);
  return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
    'phase',p_phase,'eventSequence',v_seq::text,'replayed',false,'published',true);
end
$$;

alter function private.append_execution_node_progress(uuid,uuid,uuid,bigint,text) owner to noitra_rpc_owner;
revoke all on function private.append_execution_node_progress(uuid,uuid,uuid,bigint,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.append_execution_node_progress(uuid,uuid,uuid,bigint,text) to noitra_worker;
reset role;
commit;
