-- Convert assessment leases that exhausted their three claims into explicit,
-- fenced failures instead of leaving them stuck or retrying them indefinitely.

set local role noitra_rpc_owner;

create function private.reap_expired_assessment_orchestration_jobs(p_worker uuid, p_limit integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_candidate record;
  v_run public.runs%rowtype;
  v_job public.assessment_orchestration_jobs%rowtype;
  v_processed integer := 0;
begin
  if p_worker is null or p_limit is null or p_limit not between 1 and 100 then
    raise exception 'INVALID_REAPER_REQUEST' using errcode = 'P0001';
  end if;

  for v_candidate in
    select j.workspace_id, j.run_id, min(j.lease_until) as first_expired
      from public.assessment_orchestration_jobs j
      join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
     where j.job_kind in ('preflight', 'assessment') and j.state = 'leased'
       and j.attempts >= 3 and j.lease_until < clock_timestamp()
       and r.status in ('queued', 'running')
     group by j.workspace_id, j.run_id
     order by min(j.lease_until), j.workspace_id, j.run_id
     limit p_limit
  loop
    -- Acquire the run lock first, matching publication and failure writers.
    select * into v_run from public.runs r
     where r.workspace_id = v_candidate.workspace_id and r.id = v_candidate.run_id
     for update skip locked;
    if not found or v_run.status not in ('queued', 'running') then continue; end if;

    select * into v_job from public.assessment_orchestration_jobs j
     where j.workspace_id = v_candidate.workspace_id and j.run_id = v_candidate.run_id
       and j.job_kind in ('preflight', 'assessment') and j.state = 'leased'
       and j.attempts >= 3 and j.lease_until < clock_timestamp()
     order by j.lease_until, j.created_at, j.id
     limit 1 for update skip locked;
    if not found then continue; end if;

    -- Reassign the expired fence briefly to this trusted cleanup operation. The
    -- failure RPC rechecks owner, fence, state and deadline before committing.
    update public.assessment_orchestration_jobs
       set lease_owner = p_worker, lease_until = clock_timestamp() + interval '30 seconds'
     where workspace_id = v_job.workspace_id and id = v_job.id
       and state = 'leased' and fence = v_job.fence and lease_until < clock_timestamp();
    if not found then continue; end if;
    perform private.fail_assessment_orchestration_job(
      p_worker, v_job.workspace_id, v_job.run_id, v_job.id, v_job.fence,
      'ASSESSMENT_RETRY_EXHAUSTED'
    );
    v_processed := v_processed + 1;
  end loop;
  return v_processed;
end
$$;

revoke all on function private.reap_expired_assessment_orchestration_jobs(uuid, integer)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.reap_expired_assessment_orchestration_jobs(uuid, integer)
  to noitra_worker;
alter function private.reap_expired_assessment_orchestration_jobs(uuid, integer)
  owner to noitra_rpc_owner;

reset role;
