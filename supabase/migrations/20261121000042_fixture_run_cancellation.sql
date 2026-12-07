-- User-initiated stop for an admitted fixture run. The job lock order matches
-- claim_fixture_job and complete_fixture_job (job rows before the run row).
create function private.cancel_fixture_run(p_actor uuid,p_workspace uuid,p_run uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_run public.runs%rowtype;
 v_reservation public.reservations%rowtype;
 v_seq bigint;
begin
 if p_actor is null or p_workspace is null or p_run is null then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 if not exists(
  select 1 from public.memberships m join public.workspaces w
   on w.id=m.workspace_id and w.state='active'
  where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active'
 ) then raise exception 'NOT_FOUND' using errcode='P0001'; end if;

 -- Match the worker's job -> run lock order so stop and completion serialize.
 perform 1 from public.jobs j
  where j.workspace_id=p_workspace and j.run_id=p_run
  order by j.lane_id for update;
 select * into v_run from public.runs r
  where r.workspace_id=p_workspace and r.id=p_run for update;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if v_run.manifest->>'profile' is distinct from 'fixture' then
  raise exception 'PROFILE_MISMATCH' using errcode='P0001';
 end if;
 if v_run.status not in ('queued','running') then
  return jsonb_build_object('schemaVersion',1,'runId',p_run,'status',v_run.status,'changed',false);
 end if;

 if exists(
  select 1 from public.run_lanes l
  where l.workspace_id=p_workspace and l.run_id=p_run
    and l.status in ('queued','running')
    and not exists(
     select 1 from public.reservations r
     where r.workspace_id=l.workspace_id and r.run_id=l.run_id and r.lane_id=l.id
       and r.resource_unit='request' and r.state='held'
    )
 ) then raise exception 'CANCELLATION_STATE_INCONSISTENT' using errcode='P0001'; end if;

 update public.jobs set state='cancelled',lease_owner=null,lease_until=null,fence=fence+1
  where workspace_id=p_workspace and run_id=p_run and state in ('ready','leased');
 update public.run_lanes set status='cancelled'
  where workspace_id=p_workspace and run_id=p_run and status in ('queued','running');

 for v_reservation in
  select r.* from public.reservations r
  where r.workspace_id=p_workspace and r.run_id=p_run
    and r.resource_unit='request' and r.state='held'
  order by r.budget_account_id,r.id for update
 loop
  update public.reservations set state='released',settled_units=0,settled_at=clock_timestamp()
   where workspace_id=v_reservation.workspace_id and idempotency_key=v_reservation.idempotency_key and state='held';
  if not found then raise exception 'CANCELLATION_STATE_INCONSISTENT' using errcode='P0001'; end if;
  update public.budget_accounts
   set held_units=held_units-v_reservation.reserved_units,revision=revision+1
   where workspace_id=p_workspace and id=v_reservation.budget_account_id
     and held_units>=v_reservation.reserved_units;
  if not found then raise exception 'BUDGET_SETTLEMENT_INCONSISTENT' using errcode='P0001'; end if;
 end loop;

 update public.runs set status='cancelled',status_version=status_version+1,updated_at=clock_timestamp()
  where workspace_id=p_workspace and id=p_run;
 select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
  where e.workspace_id=p_workspace and e.run_id=p_run;
 insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace,p_run,v_seq,'RunTerminal',jsonb_build_object('status','cancelled','profile','fixture'));
 update public.submission_keys set retain_until=clock_timestamp()+interval '7 days'
  where workspace_id=p_workspace and run_id=p_run;
 return jsonb_build_object('schemaVersion',1,'runId',p_run,'status','cancelled','changed',true);
end $$;

grant select on public.memberships,public.workspaces,public.jobs,public.runs,
 public.run_lanes,public.reservations,public.budget_accounts,public.run_events,
 public.submission_keys to noitra_rpc_owner;
grant update on public.jobs,public.runs,public.run_lanes,public.reservations,
 public.budget_accounts,public.submission_keys to noitra_rpc_owner;
grant insert on public.run_events to noitra_rpc_owner;
revoke all on function private.cancel_fixture_run(uuid,uuid,uuid) from public,anon,authenticated,noitra_worker;
grant execute on function private.cancel_fixture_run(uuid,uuid,uuid) to noitra_web;
alter function private.cancel_fixture_run(uuid,uuid,uuid) owner to noitra_rpc_owner;
