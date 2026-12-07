-- Live cancellation terminalizes the public run/lane projection and asks active
-- execution workers to stop through the lease-preserving cancellation trigger.
-- Budget holds and leased nodes remain untouched until provider effects reconcile.
begin;

grant select on public.workspaces, public.memberships, public.runs, public.run_lanes,
  public.submission_keys to noitra_rpc_owner;
grant update on public.runs, public.run_lanes, public.submission_keys to noitra_rpc_owner;
grant select, insert on public.run_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.cancel_live_run_v1(p_actor uuid, p_workspace uuid, p_run uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_active_lanes integer;
  v_seq bigint;
begin
  if p_actor is null or p_workspace is null or p_run is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
    where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active'
  ) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  -- Match execution terminal writers: run first, then lanes. Updating a live
  -- lane invokes request_execution_lane_sibling_cancellation(), which records
  -- cancel_requested without clearing a leased worker's fence.
  select * into v_run from public.runs r
   where r.workspace_id = p_workspace and r.id = p_run for update;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_run.manifest ->> 'profile' is distinct from 'live' then
    raise exception 'PROFILE_MISMATCH' using errcode = 'P0001';
  end if;
  if v_run.status not in ('queued', 'running') then
    return jsonb_build_object('schemaVersion', 1, 'runId', p_run,
      'profile', 'live', 'status', v_run.status, 'changed', false);
  end if;

  perform 1 from public.run_lanes l
   where l.workspace_id = p_workspace and l.run_id = p_run
     and l.status in ('queued', 'running') order by l.id for update;
  get diagnostics v_active_lanes = row_count;
  if v_active_lanes = 0 then
    raise exception 'CANCELLATION_STATE_INCONSISTENT' using errcode = 'P0001';
  end if;

  update public.run_lanes set status = 'cancelled'
   where workspace_id = p_workspace and run_id = p_run and status in ('queued', 'running');
  if not found then raise exception 'CANCELLATION_STATE_INCONSISTENT' using errcode = 'P0001'; end if;

  update public.runs set status = 'cancelled', status_version = status_version + 1,
    updated_at = clock_timestamp()
   where workspace_id = p_workspace and id = p_run and status in ('queued', 'running');
  if not found then raise exception 'CANCELLATION_STATE_INCONSISTENT' using errcode = 'P0001'; end if;

  select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
   where e.workspace_id = p_workspace and e.run_id = p_run;
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace, p_run, v_seq, 'RunTerminal', jsonb_build_object(
    'status', 'cancelled', 'profile', 'live', 'reasonCategory', 'USER_REQUESTED'));
  update public.submission_keys set retain_until = clock_timestamp() + interval '7 days'
   where workspace_id = p_workspace and run_id = p_run;

  return jsonb_build_object('schemaVersion', 1, 'runId', p_run,
    'profile', 'live', 'status', 'cancelled', 'changed', true);
end
$$;

alter function private.cancel_live_run_v1(uuid, uuid, uuid) owner to noitra_rpc_owner;
revoke all on function private.cancel_live_run_v1(uuid, uuid, uuid)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.cancel_live_run_v1(uuid, uuid, uuid) to noitra_web;
reset role;
commit;
