-- Persist a terminal assessment failure and return only that unexecuted stage's
-- held reservations. The same command is used for preflight, which gates every lane.

set local role noitra_rpc_owner;

create function private.fail_assessment_orchestration_job(
  p_worker uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_job_id uuid,
  p_fence bigint,
  p_reason_category text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_job public.assessment_orchestration_jobs%rowtype;
  v_reservation record;
  v_open_lanes boolean;
  v_run_status text;
  v_seq bigint;
begin
  if p_worker is null or p_workspace_id is null or p_run_id is null or p_job_id is null
     or p_fence is null or p_fence < 1
     or p_reason_category is null or p_reason_category !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  -- Match the run-first lock order used by all assessment publication commands.
  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = p_run_id for update;
  if not found or v_run.status in ('succeeded', 'incomplete', 'failed', 'cancelled') then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_job from public.assessment_orchestration_jobs j
   where j.workspace_id = p_workspace_id and j.id = p_job_id for update;
  if not found or v_job.run_id <> p_run_id or v_job.job_kind not in ('preflight', 'assessment')
     or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  update public.assessment_orchestration_jobs
     set state = 'failed', lease_owner = null, lease_until = null
   where workspace_id = p_workspace_id and id = p_job_id;
  insert into public.assessment_orchestration_events(
    workspace_id, run_id, job_id, lease_fence, event_type, reason_category, actor_id
  ) values (p_workspace_id, p_run_id, p_job_id, p_fence, 'failed', p_reason_category, p_worker);

  if v_job.job_kind = 'preflight' then
    update public.assessment_orchestration_jobs
       set state = 'cancelled', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and id <> p_job_id
       and state in ('ready', 'leased');
    insert into public.assessment_orchestration_events(
      workspace_id, run_id, job_id, lease_fence, event_type, reason_category, actor_id
    )
    select p_workspace_id, p_run_id, j.id, j.fence, 'cancelled', 'PREFLIGHT_FAILED', p_worker
      from public.assessment_orchestration_jobs j
     where j.workspace_id = p_workspace_id and j.run_id = p_run_id and j.id <> p_job_id
       and j.state = 'cancelled'
       and not exists (select 1 from public.assessment_orchestration_events e
         where e.workspace_id = p_workspace_id and e.job_id = j.id and e.event_type = 'cancelled');
    update public.jobs
       set state = 'cancelled', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and state in ('ready', 'leased');
    update public.run_lanes set status = 'cancelled'
     where workspace_id = p_workspace_id and run_id = p_run_id and status in ('queued', 'running');
  else
    update public.assessment_orchestration_jobs
       set state = 'cancelled', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and lane_id = v_job.lane_id
       and id <> p_job_id and state in ('ready', 'leased');
    insert into public.assessment_orchestration_events(
      workspace_id, run_id, job_id, lease_fence, event_type, reason_category, actor_id
    )
    select p_workspace_id, p_run_id, j.id, j.fence, 'cancelled', 'ASSESSMENT_FAILED', p_worker
      from public.assessment_orchestration_jobs j
     where j.workspace_id = p_workspace_id and j.run_id = p_run_id and j.lane_id = v_job.lane_id
       and j.id <> p_job_id and j.state = 'cancelled'
       and not exists (select 1 from public.assessment_orchestration_events e
         where e.workspace_id = p_workspace_id and e.job_id = j.id and e.event_type = 'cancelled');
    update public.jobs
       set state = 'cancelled', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and lane_id = v_job.lane_id
       and state in ('ready', 'leased');
    update public.run_lanes set status = 'failed'
     where workspace_id = p_workspace_id and run_id = p_run_id and id = v_job.lane_id
       and status in ('queued', 'running');
  end if;

  -- Reservation rows are the ledger source. Release in deterministic account/key order,
  -- then decrement exactly the held amount on each corresponding budget account.
  for v_reservation in
    select r.idempotency_key, r.budget_account_id, r.reserved_units
      from public.reservations r
     where r.workspace_id = p_workspace_id and r.run_id = p_run_id
       and r.state = 'held'
       and (v_job.job_kind = 'preflight' or r.lane_id = v_job.lane_id)
     order by r.budget_account_id, r.idempotency_key
     for update
  loop
    update public.reservations
       set state = 'released', settled_units = 0, settled_at = clock_timestamp()
     where workspace_id = p_workspace_id and idempotency_key = v_reservation.idempotency_key
       and state = 'held';
    if not found then raise exception 'RESERVATION_STATE_CHANGED' using errcode = 'P0001'; end if;
    update public.budget_accounts
       set held_units = held_units - v_reservation.reserved_units,
           revision = revision + 1
     where workspace_id = p_workspace_id and id = v_reservation.budget_account_id
       and held_units >= v_reservation.reserved_units;
    if not found then raise exception 'BUDGET_RELEASE_INCONSISTENT' using errcode = 'P0001'; end if;
  end loop;

  select exists (
    select 1 from public.run_lanes l where l.workspace_id = p_workspace_id and l.run_id = p_run_id
      and l.status in ('queued', 'running')
  ) into v_open_lanes;
  v_run_status := case when v_open_lanes then 'running' else 'incomplete' end;
  update public.runs set status = v_run_status, status_version = status_version + 1,
    updated_at = clock_timestamp() where workspace_id = p_workspace_id and id = p_run_id;
  select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
   where e.workspace_id = p_workspace_id and e.run_id = p_run_id;
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace_id, p_run_id, v_seq, 'AssessmentFailed', jsonb_build_object(
    'schemaVersion', 1, 'runId', p_run_id, 'seq', v_seq,
    'laneId', v_job.lane_id, 'stageDisposition', 'failed', 'reasonCategory', p_reason_category
  ));
  if not v_open_lanes then
    insert into public.run_events(workspace_id, run_id, seq, kind, payload)
    values (p_workspace_id, p_run_id, v_seq + 1, 'RunTerminal', jsonb_build_object(
      'status', 'incomplete', 'reasonCategory', p_reason_category
    ));
    update public.submission_keys set retain_until = clock_timestamp() + interval '7 days'
     where workspace_id = p_workspace_id and run_id = p_run_id;
  end if;
  return jsonb_build_object('runId', p_run_id, 'jobId', p_job_id,
    'laneId', v_job.lane_id, 'status', v_run_status, 'reasonCategory', p_reason_category);
end
$$;

revoke all on function private.fail_assessment_orchestration_job(uuid, uuid, uuid, uuid, bigint, text)
  from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.fail_assessment_orchestration_job(uuid, uuid, uuid, uuid, bigint, text)
  owner to noitra_rpc_owner;
grant execute on function private.fail_assessment_orchestration_job(uuid, uuid, uuid, uuid, bigint, text)
  to noitra_worker;

reset role;
