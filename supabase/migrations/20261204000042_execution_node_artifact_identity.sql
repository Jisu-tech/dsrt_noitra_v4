-- Read the immutable execution-job timestamp under its active lease so artifact
-- manifests can be reconstructed byte-for-byte after a lost worker acknowledgment.
begin;

grant select on private.execution_node_jobs to noitra_rpc_owner;
grant select on public.workspaces, public.runs, public.run_lanes, public.jobs,
  public.memberships, public.route_binding_invalidation_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_execution_node_artifact_identity_v1(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype; v_run public.runs%rowtype;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_NODE_ARTIFACT_IDENTITY_REQUEST' using errcode = '22023';
  end if;
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_ARTIFACT_IDENTITY_LEASE_LOST' using errcode = 'P0001';
  end if;
  select r.* into v_run from public.runs r
   where r.workspace_id=p_workspace_id and r.id=v_job.run_id for share;
  if not found or v_run.status not in ('queued','running')
     or not exists(select 1 from public.workspaces w where w.id=p_workspace_id and w.state='active')
     or not exists(select 1 from public.memberships m where m.workspace_id=p_workspace_id
       and m.user_id=v_run.user_id and m.state='active')
     or not exists(select 1 from public.run_lanes l where l.workspace_id=p_workspace_id
       and l.run_id=v_job.run_id and l.id=v_job.lane_id and l.status in ('queued','running'))
     or not exists(select 1 from public.jobs q where q.workspace_id=p_workspace_id and q.run_id=v_job.run_id
       and q.lane_id=v_job.lane_id and q.state='ready' and q.gate_state='execution')
     or exists(select 1 from public.route_binding_invalidation_events x where x.workspace_id=p_workspace_id
       and x.route_binding_id=v_job.route_binding_id and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id
       and x.stage_generation=v_job.stage_generation) then
    raise exception 'EXECUTION_NODE_ARTIFACT_IDENTITY_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,
    'nodeId',v_job.node_id,
    'createdAtUtc',to_char(v_job.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

reset role;
alter function private.read_execution_node_artifact_identity_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.read_execution_node_artifact_identity_v1(uuid,uuid,uuid,bigint)
  from public, anon, authenticated, noitra_web;
grant execute on function private.read_execution_node_artifact_identity_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;

commit;
