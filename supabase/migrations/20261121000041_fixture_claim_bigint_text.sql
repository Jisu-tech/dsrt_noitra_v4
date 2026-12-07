-- Keep PostgreSQL bigint lease fences exact across the JSON/JavaScript boundary.

set local role noitra_rpc_owner;

create or replace function private.claim_fixture_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.jobs%rowtype;
  v_manifest jsonb;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job
    from public.jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   where r.manifest->>'profile' = 'fixture'
     and (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
   order by j.ready_at, j.run_id
   limit 1 for update of j skip locked;
  if not found then return null; end if;

  update public.jobs
     set state = 'leased', lease_owner = p_worker,
         lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
         fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
   returning * into v_job;
  select r.manifest into v_manifest from public.runs r
   where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id for update;
  update public.runs set status = 'running', status_version = status_version + 1,
    updated_at = clock_timestamp() where workspace_id = v_job.workspace_id and id = v_job.run_id;
  update public.run_lanes set status = 'running'
   where workspace_id = v_job.workspace_id and id = v_job.lane_id and status = 'queued';
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  select v_job.workspace_id, v_job.run_id, coalesce(max(e.seq), 0) + 1,
    'StageStarted', jsonb_build_object('stage', 'fixture_execution', 'laneKind', v_job.kind)
    from public.run_events e where e.workspace_id = v_job.workspace_id and e.run_id = v_job.run_id;
  return jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', v_job.workspace_id,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'kind', v_job.kind,
    'fence', v_job.fence::text,
    'manifest', v_manifest,
    'inputDigest', v_manifest->>'inputDigest'
  );
end
$$;

revoke all on function private.claim_fixture_job(uuid, integer)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.claim_fixture_job(uuid, integer)
  to noitra_worker;
alter function private.claim_fixture_job(uuid, integer)
  owner to noitra_rpc_owner;

reset role;
