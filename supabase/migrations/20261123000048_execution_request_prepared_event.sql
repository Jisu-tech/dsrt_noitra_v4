-- Persist a content-free milestone after the exact request proof has been
-- prepared and before provider dispatch. This is observability only; the
-- send-permit and provider authorization path remain authoritative.
begin;

grant select on public.runs, public.run_events, private.execution_node_jobs,
  private.execution_attempts to noitra_rpc_owner;
grant insert on public.run_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.append_execution_request_prepared(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_job private.execution_node_jobs%rowtype;
  v_seq bigint;
  v_existing_seq bigint;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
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
  if not found or v_job.run_id<>v_run.id or v_job.execution_kind<>'model'
     or v_job.state<>'leased' or v_job.lease_owner<>p_worker
     or v_job.fence<>p_fence or v_job.lease_until<=clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  if v_run.status not in ('queued','running') then
    raise exception 'EXECUTION_RUN_NOT_ACTIVE' using errcode = 'P0001';
  end if;

  if not exists (select 1 from private.execution_attempts a
      where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
        and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
        and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
        and a.worker_id=p_worker and a.lease_fence=p_fence
        and a.dispatch_state='prepared' and a.content_state='none'
        and a.request_proof_body is not null and a.request_proof_digest is not null) then
    raise exception 'EXECUTION_PREPARED_REQUEST_UNAVAILABLE' using errcode = '23514';
  end if;

  select (e.payload->>'seq')::bigint into v_existing_seq from public.run_events e
   where e.workspace_id=p_workspace_id and e.run_id=v_run.id
     and e.kind='ExecutionRequestPrepared'
     and e.payload->>'executionJobId'=p_execution_job_id::text
     and e.payload->>'leaseFence'=p_fence::text
   limit 1;
  if found then
    return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
      'phase','request_prepared','eventSequence',v_existing_seq::text,'replayed',true,'published',true);
  end if;

  select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
   where e.workspace_id=p_workspace_id and e.run_id=v_run.id;
  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace_id,v_run.id,v_seq,'ExecutionRequestPrepared',jsonb_build_object(
    'schemaVersion',1,'runId',v_run.id,'seq',v_seq,'laneId',v_job.lane_id,
    'stage','execution','stageDisposition','request_prepared','reasonCategory',null,
    'executionJobId',p_execution_job_id,'leaseFence',p_fence::text));
  return jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
    'phase','request_prepared','eventSequence',v_seq::text,'replayed',false,'published',true);
end
$$;

alter function private.append_execution_request_prepared(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.append_execution_request_prepared(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.append_execution_request_prepared(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
