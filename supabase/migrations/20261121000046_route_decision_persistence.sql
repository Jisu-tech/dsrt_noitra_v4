-- N4-07 fenced persistence for selected or terminally blocked route decisions.
-- A selected result does not reserve allocations or authorize provider egress.

create function private.persist_route_decision(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_fence bigint,
  p_decision jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
  v_existing public.route_decisions%rowtype;
  v_decision_id uuid;
  v_run_id uuid;
  v_lane_id uuid;
  v_generation bigint;
  v_plan_decision_id uuid;
  v_plan_candidate_id uuid;
  v_input jsonb;
  v_body jsonb;
  v_input_bytes bytea;
  v_body_bytes bytea;
  v_mode text;
  v_lane_kind text;
  v_status text;
  v_selection_basis text;
  v_run public.runs%rowtype;
  v_reservation record;
  v_open_lanes boolean;
  v_run_status text;
  v_reason_category text;
  v_seq bigint;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_fence is null or p_fence < 1 or p_decision is null
     or jsonb_typeof(p_decision) is distinct from 'object'
     or p_decision->>'schemaVersion' is distinct from '1'
     or octet_length(convert_to(p_decision::text, 'UTF8')) > 600000 then
    raise exception 'INVALID_ROUTE_DECISION' using errcode = 'P0001';
  end if;

  -- Validate all identity and canonical-byte fields before touching state. The table
  -- constraints and publication trigger perform the complete pin and digest checks.
  if p_decision->>'decisionKind' is distinct from 'search'
     or p_decision->>'status' is null
     or p_decision->>'status' not in ('selected', 'selected_approximate', 'blocked')
     or p_decision->>'selectionBasis' is null
     or p_decision->>'selectionBasis' not in ('expected', 'upper_bound', 'none')
     or jsonb_typeof(p_decision->'decisionInput') is distinct from 'object'
     or jsonb_typeof(p_decision->'decisionBody') is distinct from 'object'
     or jsonb_typeof(p_decision->'reasonCodes') is distinct from 'array'
     or (case when jsonb_typeof(p_decision->'reasonCodes') = 'array' then
       jsonb_array_length(p_decision->'reasonCodes') <> 1 or exists (
         select 1 from jsonb_array_elements(p_decision->'reasonCodes') reason(value)
          where jsonb_typeof(reason.value) is distinct from 'string'
             or reason.value #>> '{}' !~ '^[A-Z][A-Z0-9_]{0,63}$'
       ) else true end)
     or p_decision->'decisionBody'->>'status' is distinct from p_decision->>'status'
     or p_decision->'decisionBody'->>'reasonCode' is distinct from p_decision->'reasonCodes'->>0
     or p_decision->'decisionBody'->>'reasonCode' not in (
       'ROUTE_ASSIGNMENT_SELECTED', 'SEARCH_LIMIT', 'NO_ELIGIBLE_ASSIGNMENT',
       'COST_BASIS_INCOMPARABLE', 'PLAN_INTEGRITY_FAILED'
     )
     or jsonb_typeof(p_decision->'canonicalInputBase64') is distinct from 'string'
     or jsonb_typeof(p_decision->'canonicalDecisionBase64') is distinct from 'string'
     or coalesce(p_decision->>'inputDigest', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_decision->>'decisionDigest', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_decision->>'routeDecisionDigest', '') !~ '^[0-9a-f]{64}$'
     or p_decision->'decisionBody'->>'digest' is distinct from p_decision->>'routeDecisionDigest'
     or p_decision->>'runId' is null or p_decision->>'laneId' is null
     or p_decision->>'routeDecisionId' is null or p_decision->>'stageGeneration' is null
     or p_decision->>'planDecisionId' is null or p_decision->>'planCandidateId' is null
     or p_decision->>'mode' is null
     or p_decision->>'mode' not in ('work', 'war_soul', 'war_noitra')
     or p_decision->>'laneKind' is null
     or p_decision->>'laneKind' not in ('soul', 'noitra')
     or p_decision->>'planDigest' is null
     or p_decision->>'policyRevisionId' is null
     or p_decision->>'catalogSnapshotId' is null
     or p_decision->>'costModelRevisionId' is null then
    raise exception 'INVALID_ROUTE_DECISION' using errcode = 'P0001';
  end if;

  if (p_decision->>'status' = 'blocked' and p_decision->>'selectionBasis' <> 'none')
     or (p_decision->>'status' in ('selected', 'selected_approximate')
         and p_decision->>'selectionBasis' not in ('expected', 'upper_bound'))
     or (p_decision->>'status' = 'selected'
         and p_decision->'decisionBody'->>'reasonCode' <> 'ROUTE_ASSIGNMENT_SELECTED')
     or (p_decision->>'status' = 'selected_approximate'
         and p_decision->'decisionBody'->>'reasonCode' <> 'SEARCH_LIMIT') then
    raise exception 'INVALID_ROUTE_DECISION' using errcode = 'P0001';
  end if;

  v_decision_id := (p_decision->>'routeDecisionId')::uuid;
  v_run_id := (p_decision->>'runId')::uuid;
  v_lane_id := (p_decision->>'laneId')::uuid;
  v_generation := (p_decision->>'stageGeneration')::bigint;
  v_plan_decision_id := (p_decision->>'planDecisionId')::uuid;
  v_plan_candidate_id := (p_decision->>'planCandidateId')::uuid;
  v_mode := p_decision->>'mode';
  v_lane_kind := p_decision->>'laneKind';
  v_status := p_decision->>'status';
  v_selection_basis := p_decision->>'selectionBasis';
  v_input := p_decision->'decisionInput';
  v_body := p_decision->'decisionBody';
  v_input_bytes := decode(p_decision->>'canonicalInputBase64', 'base64');
  v_body_bytes := decode(p_decision->>'canonicalDecisionBase64', 'base64');

  if v_generation not between 1 and 2147483647
     or v_input_bytes is null or octet_length(v_input_bytes) not between 1 and 131072
     or v_body_bytes is null or octet_length(v_body_bytes) not between 1 and 65536
     or convert_from(v_input_bytes, 'UTF8')::jsonb is distinct from v_input
     or convert_from(v_body_bytes, 'UTF8')::jsonb is distinct from v_body then
    raise exception 'INVALID_ROUTE_DECISION' using errcode = 'P0001';
  end if;

  select * into v_job
    from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for update;
  if not found or v_job.run_id <> v_run_id or v_job.lane_id <> v_lane_id
     or v_job.stage_generation <> v_generation or v_job.plan_decision_id <> v_plan_decision_id then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  -- A committed command may be retried after a lost acknowledgement. Accept only an
  -- exact replay under the still-current fence; never replace the decision for it.
  select * into v_existing from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.run_id = v_run_id and d.lane_id = v_lane_id
     and d.stage_generation = v_generation and d.lease_fence = p_fence;
  if found then
    if v_existing.route_decision_id <> v_decision_id
       or v_existing.worker_id <> p_worker
       or v_existing.plan_decision_id <> v_plan_decision_id
       or v_existing.plan_candidate_id <> v_plan_candidate_id
       or v_existing.mode <> v_mode
       or v_existing.lane_kind <> v_lane_kind
       or v_existing.plan_digest <> p_decision->>'planDigest'
       or v_existing.policy_revision_id <> (p_decision->>'policyRevisionId')::uuid
       or v_existing.catalog_snapshot_id <> (p_decision->>'catalogSnapshotId')::uuid
       or v_existing.cost_model_revision_id <> (p_decision->>'costModelRevisionId')::uuid
       or v_existing.status <> v_status
       or v_existing.selection_basis <> v_selection_basis
       or v_existing.reason_codes is distinct from
          array(select jsonb_array_elements_text(p_decision->'reasonCodes'))
       or v_existing.decision_input <> v_input
       or v_existing.decision_body <> v_body
       or v_existing.canonical_input <> v_input_bytes
       or v_existing.canonical_decision <> v_body_bytes
       or v_existing.decision_digest <> p_decision->>'decisionDigest'
       or v_existing.input_digest <> p_decision->>'inputDigest'
       or v_existing.route_decision_digest <> p_decision->>'routeDecisionDigest'
       or v_job.route_decision_id is distinct from v_existing.route_decision_id then
      raise exception 'ROUTE_DECISION_FENCE_CONFLICT' using errcode = 'P0001';
    end if;
    if not (
      (v_job.state = 'leased' and v_job.lease_owner = p_worker and v_job.fence = p_fence
        and v_job.lease_until > clock_timestamp())
      or (v_job.state = 'bound' and v_status <> 'blocked' and v_job.fence = p_fence
        and v_job.route_decision_id = v_existing.route_decision_id)
      or (v_job.state = 'blocked' and v_status = 'blocked' and v_job.fence = p_fence
        and v_job.route_decision_id = v_existing.route_decision_id)
    ) then
      raise exception 'LEASE_LOST' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion', 1, 'routeDecisionId', v_existing.route_decision_id,
      'status', v_existing.status, 'decisionDigest', v_existing.decision_digest, 'replayed', true);
  end if;

  if v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  if v_job.route_decision_id is not null then
    raise exception 'ROUTE_DECISION_ALREADY_PERSISTED' using errcode = 'P0001';
  end if;

  insert into public.route_decisions(
    workspace_id, route_decision_id, run_id, lane_id, stage_generation,
    plan_decision_id, plan_candidate_id, mode, lane_kind, plan_digest,
    policy_revision_id, catalog_snapshot_id, cost_model_revision_id,
    decision_kind, status, selection_basis, reason_codes, decision_input,
    decision_body, canonical_input, canonical_decision, input_digest,
    decision_digest, route_decision_digest, worker_id, lease_fence
  ) values (
    p_workspace_id, v_decision_id, v_run_id, v_lane_id, v_generation,
    v_plan_decision_id, v_plan_candidate_id, v_mode, v_lane_kind,
    p_decision->>'planDigest', (p_decision->>'policyRevisionId')::uuid,
    (p_decision->>'catalogSnapshotId')::uuid, (p_decision->>'costModelRevisionId')::uuid,
    'search', v_status, v_selection_basis,
    array(select jsonb_array_elements_text(p_decision->'reasonCodes')),
    v_input, v_body, v_input_bytes, v_body_bytes, p_decision->>'inputDigest',
    p_decision->>'decisionDigest', p_decision->>'routeDecisionDigest', p_worker, p_fence
  );

  if v_status = 'blocked' then
    -- A route search can only fail before any execution binding exists. Refuse to
    -- release a parent hold if a prior generation or subledger allocation needs
    -- explicit invalidation/reconciliation.
    if v_generation <> 1 or exists (
      select 1 from public.route_bindings b
       where b.workspace_id = p_workspace_id and b.run_id = v_run_id and b.lane_id = v_lane_id
    ) or exists (
      select 1 from public.route_hold_allocations a
       where a.workspace_id = p_workspace_id and a.run_id = v_run_id and a.lane_id = v_lane_id
    ) then
      raise exception 'ROUTE_BLOCKED_RECONCILIATION_REQUIRED' using errcode = 'P0001';
    end if;

    select * into v_run from public.runs r
     where r.workspace_id = p_workspace_id and r.id = v_run_id for update;
    if not found or v_run.status not in ('queued', 'running') then
      raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
    end if;
    if not exists (
      select 1 from public.run_lanes l
       where l.workspace_id = p_workspace_id and l.run_id = v_run_id
         and l.id = v_lane_id and l.status in ('queued', 'running')
    ) then
      raise exception 'LANE_UNAVAILABLE' using errcode = 'P0001';
    end if;

    v_reason_category := p_decision->'reasonCodes'->>0;
    if v_reason_category is null then v_reason_category := 'NO_ELIGIBLE_ASSIGNMENT'; end if;

    update public.jobs set state = 'failed', gate_state = 'blocked',
      lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = v_run_id and lane_id = v_lane_id
       and state in ('ready', 'leased');
    if not found then raise exception 'ROUTING_GATE_UNAVAILABLE' using errcode = 'P0001'; end if;

    update public.run_lanes set status = 'failed'
     where workspace_id = p_workspace_id and run_id = v_run_id and id = v_lane_id
       and status in ('queued', 'running');
    if not found then raise exception 'LANE_UNAVAILABLE' using errcode = 'P0001'; end if;

    for v_reservation in
      select r.idempotency_key, r.budget_account_id, r.reserved_units
        from public.reservations r
       where r.workspace_id = p_workspace_id and r.run_id = v_run_id
         and r.lane_id = v_lane_id and r.state = 'held'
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
      select 1 from public.run_lanes l where l.workspace_id = p_workspace_id
        and l.run_id = v_run_id and l.status in ('queued', 'running')
    ) into v_open_lanes;
    v_run_status := case when v_open_lanes then 'running' else 'incomplete' end;
    update public.runs set status = v_run_status, status_version = status_version + 1,
      updated_at = clock_timestamp()
     where workspace_id = p_workspace_id and id = v_run_id;

    select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
     where e.workspace_id = p_workspace_id and e.run_id = v_run_id;
    insert into public.run_events(workspace_id, run_id, seq, kind, payload)
    values (p_workspace_id, v_run_id, v_seq, 'RouteSelectionFailed', jsonb_build_object(
      'schemaVersion', 1, 'runId', v_run_id, 'seq', v_seq, 'laneId', v_lane_id,
      'stageDisposition', 'blocked', 'reasonCategory', v_reason_category
    ));
    if not v_open_lanes then
      insert into public.run_events(workspace_id, run_id, seq, kind, payload)
      values (p_workspace_id, v_run_id, v_seq + 1, 'RunTerminal', jsonb_build_object(
        'status', 'incomplete', 'profile', v_run.manifest->>'profile'
      ));
      update public.submission_keys set retain_until = clock_timestamp() + interval '7 days'
       where workspace_id = p_workspace_id and run_id = v_run_id;
    end if;
  end if;

  update private.routing_jobs
     set route_decision_id = v_decision_id,
         state = case when v_status = 'blocked' then 'blocked' else state end,
         lease_owner = case when v_status = 'blocked' then null else lease_owner end,
         lease_until = case when v_status = 'blocked' then null else lease_until end,
         finished_at = case when v_status = 'blocked' then clock_timestamp() else finished_at end
   where workspace_id = p_workspace_id and routing_job_id = p_routing_job_id
     and state = 'leased' and lease_owner = p_worker and fence = p_fence
     and lease_until > clock_timestamp();
  if not found then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;

  insert into private.routing_job_events(
    workspace_id, routing_job_id, run_id, event_type, lease_fence
  ) values (p_workspace_id, p_routing_job_id, v_run_id, 'decision_saved', p_fence);
  if v_status = 'blocked' then
    insert into private.routing_job_events(
      workspace_id, routing_job_id, run_id, event_type, lease_fence, reason_code
    ) values (p_workspace_id, p_routing_job_id, v_run_id, 'blocked', p_fence, v_reason_category);
  end if;

  return jsonb_build_object('schemaVersion', 1, 'routeDecisionId', v_decision_id,
    'status', v_status, 'decisionDigest', p_decision->>'decisionDigest', 'replayed', false);
end
$$;

revoke all on function private.persist_route_decision(uuid, uuid, uuid, bigint, jsonb)
  from public, anon, authenticated, noitra_web;
grant execute on function private.persist_route_decision(uuid, uuid, uuid, bigint, jsonb) to noitra_worker;
alter function private.persist_route_decision(uuid, uuid, uuid, bigint, jsonb) owner to noitra_rpc_owner;
grant select, insert on public.route_decisions to noitra_rpc_owner;
grant select, update on private.routing_jobs to noitra_rpc_owner;
grant select, insert on private.routing_job_events to noitra_rpc_owner;
grant select, update on public.runs, public.run_lanes, public.jobs, public.reservations,
  public.budget_accounts, public.submission_keys to noitra_rpc_owner;
grant select, insert on public.run_events to noitra_rpc_owner;
