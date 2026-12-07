-- Expired model-node leases are ambiguous outcomes. Keep their budget holds,
-- mark the node recovery-required, and close the public lane/run projection so
-- the run cannot remain indefinitely active.
begin;

grant select, update on public.runs, public.run_lanes, public.jobs, public.submission_keys,
  private.execution_node_jobs to noitra_rpc_owner;
grant select, insert on private.execution_node_job_events, public.run_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create or replace function private.recover_expired_execution_node_job(p_batch_size integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_expired record;
  v_run public.runs%rowtype;
  v_open_lanes boolean;
  v_run_status text;
  v_seq bigint;
  v_count integer := 0;
begin
  if p_batch_size not between 1 and 100 then
    raise exception 'INVALID_BATCH_SIZE' using errcode = 'P0001';
  end if;

  -- Select candidates without locking node rows first. Terminal execution RPCs
  -- lock run then node; this ordering avoids a node/run lock inversion.
  for v_expired in
    select j.workspace_id,j.execution_job_id,j.route_binding_id,j.run_id,j.lane_id,
      j.stage_generation,j.node_id,j.fence
      from private.execution_node_jobs j
     where j.state='leased' and j.lease_until<=clock_timestamp()
     order by j.lease_until,j.created_at,j.execution_job_id
     limit p_batch_size
  loop
    select * into v_run from public.runs r
     where r.workspace_id=v_expired.workspace_id and r.id=v_expired.run_id
     for update skip locked;
    if not found then continue; end if;

    update private.execution_node_jobs j set state='recovery_required',lease_owner=null,
      lease_until=null,reason_code='WORKER_LEASE_EXPIRED',finished_at=clock_timestamp()
     where j.workspace_id=v_expired.workspace_id and j.execution_job_id=v_expired.execution_job_id
       and j.state='leased' and j.fence=v_expired.fence and j.lease_until<=clock_timestamp();
    if not found then continue; end if;

    insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
      run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
    values(v_expired.workspace_id,v_expired.execution_job_id,v_expired.route_binding_id,
      v_expired.run_id,v_expired.lane_id,v_expired.stage_generation,v_expired.node_id,
      'recovery_required',v_expired.fence,'WORKER_LEASE_EXPIRED');

    update public.jobs set state='failed',gate_state='blocked',lease_owner=null,lease_until=null
     where workspace_id=v_expired.workspace_id and run_id=v_expired.run_id
       and lane_id=v_expired.lane_id and state in ('ready','leased') and gate_state='execution';
    update public.run_lanes set status='failed'
     where workspace_id=v_expired.workspace_id and run_id=v_expired.run_id
       and id=v_expired.lane_id and status in ('queued','running');
    if found then
      select exists(select 1 from public.run_lanes l where l.workspace_id=v_expired.workspace_id
        and l.run_id=v_expired.run_id and l.status in ('queued','running')) into v_open_lanes;
      v_run_status := case when v_open_lanes then 'running' else 'incomplete' end;
      update public.runs set status=v_run_status,status_version=status_version+1,
        updated_at=clock_timestamp()
       where workspace_id=v_expired.workspace_id and id=v_expired.run_id
         and status in ('queued','running');
      select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
       where e.workspace_id=v_expired.workspace_id and e.run_id=v_expired.run_id;
      insert into public.run_events(workspace_id,run_id,seq,kind,payload)
      values(v_expired.workspace_id,v_expired.run_id,v_seq,'ExecutionFailed',jsonb_build_object(
        'schemaVersion',1,'runId',v_expired.run_id,'seq',v_seq,'laneId',v_expired.lane_id,
        'stage','execution','stageDisposition','recovery_required',
        'reasonCategory','WORKER_LEASE_EXPIRED'));
      if not v_open_lanes then
        insert into public.run_events(workspace_id,run_id,seq,kind,payload)
        values(v_expired.workspace_id,v_expired.run_id,v_seq+1,'RunTerminal',jsonb_build_object(
          'status','incomplete','profile',v_run.manifest->>'profile'));
        update public.submission_keys set retain_until=clock_timestamp()+interval '7 days'
         where workspace_id=v_expired.workspace_id and run_id=v_expired.run_id;
      end if;
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end
$$;

alter function private.recover_expired_execution_node_job(integer) owner to noitra_rpc_owner;
revoke all on function private.recover_expired_execution_node_job(integer)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.recover_expired_execution_node_job(integer) to noitra_worker;
reset role;
commit;
