-- Read content-free provider usage evidence only after a terminal attempt, under
-- the same worker lease that prepared and finished it. This does not authorize
-- a provider send or expose prompt/response bytes.
begin;

grant select on private.execution_node_jobs, private.execution_attempts,
  private.execution_attempt_observations to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.workspaces,
  public.memberships, public.route_binding_invalidation_events to noitra_rpc_owner;

set local role noitra_rpc_owner;

create function private.read_execution_provider_usage_source(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_count integer;
  v_bytes bigint;
  v_last_sequence integer;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_EXECUTION_USAGE_SOURCE_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job
    from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= v_now then
    raise exception 'EXECUTION_USAGE_SOURCE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select a.* into v_attempt
    from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for share;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'finished' or v_attempt.finished_at is null then
    raise exception 'EXECUTION_USAGE_SOURCE_ATTEMPT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (
       select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_USAGE_SOURCE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select count(*)::integer,
         coalesce(sum(octet_length(convert_to(o.metadata::text,'UTF8'))),0)::bigint,
         coalesce(max(o.observation_seq),0)::integer
    into v_count, v_bytes, v_last_sequence
    from private.execution_attempt_observations o
   where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id;
  if v_count < 3 or v_count > 20000 or v_bytes > 5242880
     or v_last_sequence <> v_count
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.observation_seq = 1 and o.frame_kind = 'opened')
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.observation_seq = v_last_sequence and o.frame_kind = 'terminal') then
    raise exception 'EXECUTION_USAGE_SOURCE_INCOMPLETE' using errcode = '23514';
  end if;

  select pg_catalog.jsonb_build_object(
    'schemaVersion', 1,
    'workerId', p_worker,
    'workspaceId', p_workspace_id,
    'executionJobId', p_execution_job_id,
    'leaseFence', p_lease_fence::text,
    'attemptId', p_attempt_id,
    'attemptOrdinal', v_attempt.attempt_ordinal,
    'requestProofBody', v_attempt.request_proof_body,
    'requestProofDigest', v_attempt.request_proof_digest,
    'observationCount', v_count,
    'observations', pg_catalog.jsonb_agg(o.metadata order by o.observation_seq)
  ) into v_result
    from private.execution_attempt_observations o
   where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id;

  return v_result;
end
$$;

alter function private.read_execution_provider_usage_source(uuid,uuid,uuid,bigint,uuid) owner to noitra_rpc_owner;
revoke all on function private.read_execution_provider_usage_source(uuid,uuid,uuid,bigint,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_execution_provider_usage_source(uuid,uuid,uuid,bigint,uuid)
  to noitra_worker;

reset role;
commit;
