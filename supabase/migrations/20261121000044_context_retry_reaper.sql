-- Bound context-stage lease retries and settle exhausted work through a fenced failure command.

set local role noitra_rpc_owner;

create function private.fail_context_job(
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

  -- Match context publication's run-first lock order and fence every state change.
  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = p_run_id for update;
  if not found or v_run.status in ('succeeded', 'incomplete', 'failed', 'cancelled') then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_job from public.assessment_orchestration_jobs j
   where j.workspace_id = p_workspace_id and j.id = p_job_id for update;
  if not found or v_job.run_id <> p_run_id or v_job.job_kind <> 'context'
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

  update public.assessment_orchestration_jobs
     set state = 'cancelled', lease_owner = null, lease_until = null
   where workspace_id = p_workspace_id and run_id = p_run_id and lane_id = v_job.lane_id
     and id <> p_job_id and state in ('ready', 'leased');
  insert into public.assessment_orchestration_events(
    workspace_id, run_id, job_id, lease_fence, event_type, reason_category, actor_id
  )
  select p_workspace_id, p_run_id, j.id, j.fence, 'cancelled', 'CONTEXT_FAILED', p_worker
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

  -- Release only held reservations owned by the failed lane, conserving each account ledger.
  for v_reservation in
    select r.idempotency_key, r.budget_account_id, r.reserved_units
      from public.reservations r
     where r.workspace_id = p_workspace_id and r.run_id = p_run_id
       and r.lane_id = v_job.lane_id and r.state = 'held'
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
  values (p_workspace_id, p_run_id, v_seq, 'ContextPackFailed', jsonb_build_object(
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

revoke all on function private.fail_context_job(uuid, uuid, uuid, uuid, bigint, text)
  from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.fail_context_job(uuid, uuid, uuid, uuid, bigint, text)
  owner to noitra_rpc_owner;
grant execute on function private.fail_context_job(uuid, uuid, uuid, uuid, bigint, text)
  to noitra_worker;

create function private.reap_expired_context_jobs(p_worker uuid, p_limit integer)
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
     where j.job_kind = 'context' and j.state = 'leased'
       and j.attempts >= 3 and j.lease_until < clock_timestamp()
       and r.status in ('queued', 'running')
     group by j.workspace_id, j.run_id
     order by min(j.lease_until), j.workspace_id, j.run_id
     limit p_limit
  loop
    -- Acquire the run lock before the job lock, matching context publication/failure.
    select * into v_run from public.runs r
     where r.workspace_id = v_candidate.workspace_id and r.id = v_candidate.run_id
     for update skip locked;
    if not found or v_run.status not in ('queued', 'running') then continue; end if;

    select * into v_job from public.assessment_orchestration_jobs j
     where j.workspace_id = v_candidate.workspace_id and j.run_id = v_candidate.run_id
       and j.job_kind = 'context' and j.state = 'leased'
       and j.attempts >= 3 and j.lease_until < clock_timestamp()
     order by j.lease_until, j.created_at, j.id
     limit 1 for update skip locked;
    if not found then continue; end if;

    update public.assessment_orchestration_jobs
       set lease_owner = p_worker, lease_until = clock_timestamp() + interval '30 seconds'
     where workspace_id = v_job.workspace_id and id = v_job.id
       and state = 'leased' and fence = v_job.fence and lease_until < clock_timestamp();
    if not found then continue; end if;
    perform private.fail_context_job(
      p_worker, v_job.workspace_id, v_job.run_id, v_job.id, v_job.fence,
      'CONTEXT_RETRY_EXHAUSTED'
    );
    v_processed := v_processed + 1;
  end loop;
  return v_processed;
end
$$;

revoke all on function private.reap_expired_context_jobs(uuid, integer)
  from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.reap_expired_context_jobs(uuid, integer)
  owner to noitra_rpc_owner;
grant execute on function private.reap_expired_context_jobs(uuid, integer)
  to noitra_worker;

create or replace function private.claim_context_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job public.assessment_orchestration_jobs%rowtype; v_pins public.assessment_pipeline_pins%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  perform private.reap_expired_context_jobs(p_worker, 20);
  select j.* into v_job from public.assessment_orchestration_jobs j
   join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   join public.assessment_pipeline_pins p on p.workspace_id = j.workspace_id and p.run_id = j.run_id
   join public.policy_revisions pr on pr.id = p.policy_revision_id and pr.state = 'approved'
   join public.assessment_policy_live_status ps on ps.policy_revision_id = pr.id and ps.status = 'active'
   join public.assessment_preflight_results pf on pf.workspace_id = j.workspace_id and pf.run_id = j.run_id
     and pf.is_winner and pf.disposition = 'allowed'
   join public.assessment_stage_results a on a.workspace_id = j.workspace_id and a.run_id = j.run_id
     and a.lane_id = j.lane_id and a.stage_generation = j.stage_generation and a.is_winner
     and a.disposition in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict')
   where j.job_kind = 'context' and j.attempts < 3
     and (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and r.status in ('queued', 'running')
   order by j.ready_at, j.created_at, j.id
   limit 1 for update of j skip locked;
  if not found then return null; end if;
  update public.assessment_orchestration_jobs
     set state = 'leased', lease_owner = p_worker,
         lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
         fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and id = v_job.id returning * into v_job;
  select * into v_pins from public.assessment_pipeline_pins p
   where p.workspace_id = v_job.workspace_id and p.run_id = v_job.run_id;
  select * into v_assessment from public.assessment_stage_results a
   where a.workspace_id = v_job.workspace_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation and a.is_winner;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence, event_type, actor_id)
  values (v_job.workspace_id, v_job.run_id, v_job.id, v_job.fence, 'claimed', p_worker);
  return jsonb_build_object('workspaceId', v_job.workspace_id, 'runId', v_job.run_id,
    'jobId', v_job.id, 'laneId', v_job.lane_id, 'stageGeneration', v_job.stage_generation,
    'fence', v_job.fence::text, 'inputDigest', v_pins.input_digest,
    'assessmentDigest', v_assessment.body_digest, 'policyRevisionId', v_pins.policy_revision_id,
    'taxonomyRevisionId', v_pins.taxonomy_revision_id);
end
$$;

reset role;
