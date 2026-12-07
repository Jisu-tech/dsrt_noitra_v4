-- Ensure an expired final routing attempt also closes its lane and releases the parent hold.
begin;

set local role noitra_rpc_owner;
create or replace function private.reap_expired_routing_jobs(p_limit integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
  v_eligible boolean;
  v_next_state text;
  v_count integer := 0;
begin
  if p_limit not between 1 and 500 then
    raise exception 'INVALID_REAPER_LIMIT' using errcode = 'P0001';
  end if;

  for v_job in
    select j.* from private.routing_jobs j
     where (j.state = 'leased' and j.lease_until <= clock_timestamp())
        or (j.state = 'ready' and not exists (
          select 1 from public.runs r
          join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
          join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
           where r.workspace_id = j.workspace_id and r.id = j.run_id and r.status in ('queued','running')
             and l.id = j.lane_id and l.status in ('queued','running')
             and q.state in ('ready','leased') and q.gate_state = 'routing'
        ))
     order by coalesce(j.lease_until,j.ready_at), j.created_at, j.routing_job_id
     limit p_limit for update of j skip locked
  loop
    select exists (
      select 1 from public.runs r
      join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
      join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id
         and r.status in ('queued','running') and l.id = v_job.lane_id
         and l.status in ('queued','running') and q.state in ('ready','leased')
         and q.gate_state = 'routing'
    ) into v_eligible;

    if v_eligible and v_job.state = 'leased' and v_job.attempts >= 2 then
      perform private.fail_routing_job(v_job.lease_owner,v_job.workspace_id,v_job.routing_job_id,
        v_job.fence,'ROUTING_PROCESSING_EXHAUSTED');
      v_count := v_count + 1;
      continue;
    end if;

    v_next_state := case when v_eligible then 'ready' else 'cancelled' end;
    update private.routing_jobs set state = v_next_state, lease_owner = null, lease_until = null,
      ready_at = case when v_eligible then clock_timestamp() else ready_at end,
      finished_at = case when v_eligible then null else clock_timestamp() end
     where workspace_id = v_job.workspace_id and routing_job_id = v_job.routing_job_id
       and state = v_job.state and fence = v_job.fence;
    if not found then raise exception 'ROUTING_REAPER_STATE_CHANGED' using errcode = 'P0001'; end if;

    insert into private.routing_job_events(
      workspace_id,routing_job_id,run_id,event_type,lease_fence,reason_code
    ) values (
      v_job.workspace_id,v_job.routing_job_id,v_job.run_id,
      case when v_eligible then 'retry_scheduled' else 'cancelled' end,
      v_job.fence,
      case when v_eligible then null else 'ROUTING_NO_LONGER_ELIGIBLE' end
    );
    v_count := v_count + 1;
  end loop;
  return v_count;
end
$$;

revoke all on function private.reap_expired_routing_jobs(integer)
  from public,anon,authenticated,noitra_web;
grant execute on function private.reap_expired_routing_jobs(integer) to noitra_worker;
grant execute on function private.fail_routing_job(uuid,uuid,uuid,bigint,text) to noitra_rpc_owner;
reset role;
grant select,update on private.routing_jobs to noitra_rpc_owner;
grant select on public.runs,public.run_lanes,public.jobs to noitra_rpc_owner;
grant select,insert on private.routing_job_events to noitra_rpc_owner;

commit;
