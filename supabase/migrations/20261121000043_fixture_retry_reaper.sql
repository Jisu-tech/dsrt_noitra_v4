-- Bound fixture worker retries and settle expired exhausted leases. This cleanup
-- uses the same job -> run -> reservation -> budget lock order as completion and
-- user cancellation. It is invoked by claim_fixture_job so no separate daemon is
-- required to settle a run after a worker crash.

set local role noitra_rpc_owner;

create function private.reap_one_expired_fixture_job(p_worker uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_job public.jobs%rowtype;
  v_run public.runs%rowtype;
  v_reservation record;
  v_open_lanes boolean;
  v_seq bigint;
begin
  if p_worker is null then raise exception 'INVALID_REAPER_REQUEST' using errcode = 'P0001'; end if;
  select j.* into v_job
    from public.jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   where r.manifest->>'profile' = 'fixture'
     and r.status in ('queued', 'running')
     and j.gate_state = 'open'
     and j.state = 'leased' and j.attempts >= 3 and j.lease_until < clock_timestamp()
   order by j.lease_until, j.workspace_id, j.run_id, j.lane_id
   limit 1 for update of j skip locked;
  if not found then return false; end if;

  -- Worker completion and stop use this same job -> run lock order.
  select * into v_run from public.runs r
   where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id for update;
  if not found or v_run.status not in ('queued', 'running')
     or v_run.manifest->>'profile' is distinct from 'fixture' then return false; end if;
  if not exists (
    select 1 from public.run_lanes l
     where l.workspace_id = v_job.workspace_id and l.run_id = v_job.run_id
       and l.id = v_job.lane_id and l.status in ('queued', 'running')
  ) then raise exception 'FIXTURE_FAILURE_STATE_INCONSISTENT' using errcode = 'P0001'; end if;
  if not exists (
    select 1 from public.reservations r
     where r.workspace_id = v_job.workspace_id and r.run_id = v_job.run_id
       and r.lane_id = v_job.lane_id and r.state = 'held'
  ) then raise exception 'FIXTURE_FAILURE_RESERVATION_MISSING' using errcode = 'P0001'; end if;

  update public.jobs set state = 'failed', lease_owner = null, lease_until = null
   where workspace_id = v_job.workspace_id and run_id = v_job.run_id and lane_id = v_job.lane_id
     and state = 'leased' and fence = v_job.fence and attempts >= 3
     and lease_until < clock_timestamp();
  if not found then return false; end if;
  update public.run_lanes set status = 'failed'
   where workspace_id = v_job.workspace_id and run_id = v_job.run_id and id = v_job.lane_id
     and status in ('queued', 'running');
  if not found then raise exception 'FIXTURE_FAILURE_STATE_INCONSISTENT' using errcode = 'P0001'; end if;
  select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
   where e.workspace_id = v_job.workspace_id and e.run_id = v_job.run_id;
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
   values (v_job.workspace_id, v_job.run_id, v_seq, 'StageFailed',
     jsonb_build_object('stage', 'fixture_execution', 'laneKind', v_job.kind, 'reasonCategory', 'RETRY_EXHAUSTED'));

  for v_reservation in
    select r.idempotency_key, r.budget_account_id, r.reserved_units
      from public.reservations r
     where r.workspace_id = v_job.workspace_id and r.run_id = v_job.run_id
       and r.lane_id = v_job.lane_id and r.state = 'held'
     order by r.budget_account_id, r.idempotency_key for update
  loop
    update public.reservations set state = 'released', settled_units = 0, settled_at = clock_timestamp()
     where workspace_id = v_job.workspace_id and idempotency_key = v_reservation.idempotency_key
       and state = 'held';
    if not found then raise exception 'FIXTURE_FAILURE_RESERVATION_CHANGED' using errcode = 'P0001'; end if;
    update public.budget_accounts
       set held_units = held_units - v_reservation.reserved_units, revision = revision + 1
     where workspace_id = v_job.workspace_id and id = v_reservation.budget_account_id
       and held_units >= v_reservation.reserved_units;
    if not found then raise exception 'BUDGET_RELEASE_INCONSISTENT' using errcode = 'P0001'; end if;
  end loop;

  select exists (
    select 1 from public.run_lanes l where l.workspace_id = v_job.workspace_id
      and l.run_id = v_job.run_id and l.status in ('queued', 'running')
  ) into v_open_lanes;
  if v_open_lanes then
    update public.runs set status = 'running', status_version = status_version + 1, updated_at = clock_timestamp()
     where workspace_id = v_job.workspace_id and id = v_job.run_id and status <> 'running';
  else
    update public.runs set status = 'incomplete', status_version = status_version + 1, updated_at = clock_timestamp()
     where workspace_id = v_job.workspace_id and id = v_job.run_id;
    select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
     where e.workspace_id = v_job.workspace_id and e.run_id = v_job.run_id;
    insert into public.run_events(workspace_id, run_id, seq, kind, payload)
     values (v_job.workspace_id, v_job.run_id, v_seq, 'RunTerminal',
       jsonb_build_object('status', 'incomplete', 'profile', 'fixture'));
    update public.submission_keys set retain_until = clock_timestamp() + interval '7 days'
     where workspace_id = v_job.workspace_id and run_id = v_job.run_id;
  end if;
  return true;
end
$$;

create or replace function private.claim_fixture_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.jobs%rowtype;
  v_manifest jsonb;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  perform private.reap_one_expired_fixture_job(p_worker);
  select j.* into v_job
    from public.jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   where r.manifest->>'profile' = 'fixture'
     and r.status in ('queued', 'running')
     and j.gate_state = 'open'
     and (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and j.attempts < 3
   order by j.ready_at, j.run_id, j.lane_id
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

grant select on public.jobs, public.runs, public.run_lanes, public.reservations,
  public.budget_accounts, public.run_events, public.submission_keys to noitra_rpc_owner;
grant update on public.jobs, public.runs, public.run_lanes, public.reservations,
  public.budget_accounts, public.submission_keys to noitra_rpc_owner;
grant insert on public.run_events to noitra_rpc_owner;
revoke all on function private.reap_one_expired_fixture_job(uuid)
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.claim_fixture_job(uuid, integer)
  from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.reap_one_expired_fixture_job(uuid) owner to noitra_rpc_owner;
alter function private.claim_fixture_job(uuid, integer) owner to noitra_rpc_owner;
grant execute on function private.claim_fixture_job(uuid, integer) to noitra_worker;

reset role;
