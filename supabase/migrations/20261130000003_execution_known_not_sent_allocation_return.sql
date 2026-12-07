-- Return a model attempt's child allocations only when the persisted adapter
-- evidence proves that no provider stream was opened and no usage was reported.
-- This settles no provider cost and does not release the lane's parent hold.
begin;

grant select, update on private.execution_attempts to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.execution_send_permits,
  private.execution_attempt_observations, private.execution_attempt_events to noitra_rpc_owner;
grant select, insert on private.execution_attempt_events to noitra_rpc_owner;
grant select on public.route_bound_node_allocations, public.route_hold_allocations,
  public.route_allocation_movements to noitra_rpc_owner;
grant select, insert on public.route_allocation_movements to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.settle_known_not_sent_execution_attempt_v1(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_allocation record;
  v_allocation_count integer := 0;
  v_in_flight numeric;
  v_fault_digest text;
  v_now timestamptz := clock_timestamp();
  v_event_seq integer;
  v_movement_count integer;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_KNOWN_NOT_SENT_SETTLEMENT' using errcode = 'P0001';
  end if;

  select * into v_job
    from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.execution_kind <> 'model' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= v_now then
    raise exception 'KNOWN_NOT_SENT_SETTLEMENT_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_attempt
    from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'known_not_sent' or v_attempt.content_state <> 'none'
     or v_attempt.candidate_manifest is not null or v_attempt.candidate_object_ref is not null
     or v_attempt.settlement_state not in ('reserved','settled') then
    raise exception 'KNOWN_NOT_SENT_SETTLEMENT_ATTEMPT_MISMATCH' using errcode = 'P0001';
  end if;

  if v_attempt.finished_at is null or v_attempt.reason_code is null
     or (select count(*) from private.execution_attempt_observations o
          where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id) <> 1
     or exists (select 1 from private.execution_usage_cost_estimates e
       where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id)
     or exists (select 1 from private.execution_exact_provider_cost_receipts e
       where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id)
     or not exists (select 1 from private.execution_send_permits p
       where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id
         and p.worker_id = p_worker and p.lease_fence = p_lease_fence
         and p.request_proof_digest = v_attempt.request_proof_digest and p.state = 'consumed') then
    raise exception 'KNOWN_NOT_SENT_EVIDENCE_INVALID' using errcode = '23514';
  end if;
  select o.metadata_digest into v_fault_digest
    from private.execution_attempt_observations o
   where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
     and o.frame_kind = 'fault' and o.metadata#>>'{frame,kind}' = 'fault'
     and o.metadata#>>'{frame,retryClass}' = 'known_not_sent'
     and o.metadata#>>'{frame,code}' = v_attempt.reason_code;
  if v_fault_digest is null then
    raise exception 'KNOWN_NOT_SENT_EVIDENCE_INVALID' using errcode = '23514';
  end if;

  if v_attempt.settlement_state = 'settled' then
    if not exists (
      select 1 from private.execution_attempt_events e
       where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id
         and e.event_type = 'settlement_updated' and e.dispatch_state = 'known_not_sent'
         and e.settlement_state = 'settled' and e.reason_code = 'KNOWN_NOT_SENT_ALLOCATION_RETURNED'
    ) then
      raise exception 'KNOWN_NOT_SENT_SETTLEMENT_REPLAY_MISSING' using errcode = '23514';
    end if;
    select count(*)::integer into v_allocation_count
      from public.route_bound_node_allocations a
     where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
       and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
       and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
    select count(*)::integer into v_movement_count
      from public.route_bound_node_allocations a
      join public.route_allocation_movements m on m.workspace_id = a.workspace_id
        and m.allocation_id = a.allocation_id
       and m.idempotency_key = 'known-not-sent:' || p_attempt_id::text || ':' || a.allocation_id::text
       and m.from_bucket = 'attempt_in_flight' and m.to_bucket = 'free_within_lane'
       and m.units = a.upper_units and m.evidence_digest = v_fault_digest
     where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
       and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
       and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
    if v_allocation_count < 1 or v_movement_count <> v_allocation_count then
      raise exception 'KNOWN_NOT_SENT_SETTLEMENT_REPLAY_MISMATCH' using errcode = '23514';
    end if;
    return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'settlement','settled',
      'settlementKind','known_not_sent','allocationCount',v_allocation_count,'replayed',true);
  end if;

  for v_allocation in
    select a.allocation_id, a.upper_units
      from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
     where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
       and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
       and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     order by a.allocation_id
  loop
    v_allocation_count := v_allocation_count + 1;
    select coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric)
      into v_in_flight
      from public.route_allocation_movements m
     where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
    if v_in_flight <> v_allocation.upper_units then
      raise exception 'KNOWN_NOT_SENT_ALLOCATION_NOT_IN_FLIGHT' using errcode = '23514';
    end if;
    perform private.move_route_allocation_units(
      p_workspace_id, v_allocation.allocation_id,
      'known-not-sent:' || p_attempt_id::text || ':' || v_allocation.allocation_id::text,
      'attempt_in_flight', 'free_within_lane', v_allocation.upper_units,
      v_fault_digest
    );
  end loop;
  if v_allocation_count < 1 then
    raise exception 'KNOWN_NOT_SENT_ALLOCATION_MISSING' using errcode = '23514';
  end if;

  update private.execution_attempts
     set settlement_state = 'settled', updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and settlement_state = 'reserved';
  if not found then raise exception 'KNOWN_NOT_SENT_SETTLEMENT_STATE_CONFLICT' using errcode = '40001'; end if;
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'settlement_updated','known_not_sent','none','settled',
    'KNOWN_NOT_SENT_ALLOCATION_RETURNED');

  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'settlement','settled',
    'settlementKind','known_not_sent','allocationCount',v_allocation_count,'replayed',false);
end
$$;

alter function private.settle_known_not_sent_execution_attempt_v1(uuid,uuid,uuid,bigint,uuid)
  owner to noitra_rpc_owner;
revoke all on function private.settle_known_not_sent_execution_attempt_v1(uuid,uuid,uuid,bigint,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.settle_known_not_sent_execution_attempt_v1(uuid,uuid,uuid,bigint,uuid)
  to noitra_worker;

reset role;
commit;
