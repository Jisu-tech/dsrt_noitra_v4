-- Reconcile child allocations in the same transaction that closes an expired
-- model lease. A consumed permit is a possible provider effect after a crash.
begin;

grant select, update on private.execution_attempts to noitra_rpc_owner;
grant select, update on private.execution_send_permits to noitra_rpc_owner;
grant select on private.execution_attempt_observations, private.execution_node_jobs,
  private.execution_usage_cost_estimates, private.execution_exact_provider_cost_receipts,
  private.execution_attempt_events to noitra_rpc_owner;
grant insert on private.execution_attempt_events, private.execution_permit_events to noitra_rpc_owner;
grant select on public.route_bound_node_allocations, public.route_hold_allocations,
  public.route_allocation_movements to noitra_rpc_owner;
grant select, insert on public.route_allocation_movements to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.reconcile_expired_execution_attempt_allocations_v1(
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_route_binding_id uuid,
  p_run_id uuid,
  p_lane_id uuid,
  p_stage_generation bigint,
  p_node_id text,
  p_worker_id uuid,
  p_lease_fence bigint,
  p_lease_until timestamptz
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt private.execution_attempts%rowtype;
  v_permit private.execution_send_permits%rowtype;
  v_allocation record;
  v_allocation_count integer;
  v_movement_count integer;
  v_in_flight numeric;
  v_fault_digest text;
  v_evidence_digest text;
  v_event_seq integer;
  v_updated integer := 0;
  v_now timestamptz := clock_timestamp();
begin
  if p_workspace_id is null or p_execution_job_id is null or p_route_binding_id is null
     or p_run_id is null or p_lane_id is null or p_stage_generation < 1
     or p_node_id is null or p_worker_id is null or p_lease_fence < 1
     or p_lease_until is null or p_lease_until > v_now then
    raise exception 'EXPIRED_EXECUTION_RECOVERY_SCOPE_INVALID' using errcode = 'P0001';
  end if;

  for v_attempt in
    select a.* from private.execution_attempts a
     where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
       and a.run_id = p_run_id and a.lane_id = p_lane_id and a.stage_generation = p_stage_generation
       and a.node_id = p_node_id and a.worker_id = p_worker_id and a.lease_fence = p_lease_fence
       and a.settlement_state in ('reserved','estimated','pending')
       and exists (select 1 from private.execution_send_permits p
         where p.workspace_id = a.workspace_id and p.attempt_id = a.attempt_id
           and p.worker_id = p_worker_id and p.lease_fence = p_lease_fence
           and p.request_proof_digest = a.request_proof_digest and p.state = 'consumed')
     order by a.attempt_ordinal
     for update of a
  loop
    select p.* into v_permit from private.execution_send_permits p
     where p.workspace_id = p_workspace_id and p.attempt_id = v_attempt.attempt_id
       and p.worker_id = p_worker_id and p.lease_fence = p_lease_fence
       and p.request_proof_digest = v_attempt.request_proof_digest and p.state = 'consumed';
    if not found then raise exception 'EXPIRED_EXECUTION_CONSUMED_PERMIT_MISSING' using errcode = '23514'; end if;

    if v_attempt.dispatch_state = 'known_not_sent'
       and v_attempt.content_state = 'none' and v_attempt.finished_at is not null
       and v_attempt.reason_code is not null and v_attempt.candidate_manifest is null
       and v_attempt.candidate_object_ref is null
       and (select count(*) from private.execution_attempt_observations o
         where o.workspace_id = p_workspace_id and o.attempt_id = v_attempt.attempt_id) = 1
       and not exists (select 1 from private.execution_usage_cost_estimates e
         where e.workspace_id = p_workspace_id and e.attempt_id = v_attempt.attempt_id)
       and not exists (select 1 from private.execution_exact_provider_cost_receipts e
         where e.workspace_id = p_workspace_id and e.attempt_id = v_attempt.attempt_id) then
      select o.metadata_digest into v_fault_digest
        from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = v_attempt.attempt_id
         and o.frame_kind = 'fault' and o.metadata#>>'{frame,kind}' = 'fault'
         and o.metadata#>>'{frame,retryClass}' = 'known_not_sent'
         and o.metadata#>>'{frame,code}' = v_attempt.reason_code;
      if v_fault_digest is null then
        raise exception 'EXPIRED_EXECUTION_NO_SEND_EVIDENCE_INVALID' using errcode = '23514';
      end if;

      select count(*)::integer into v_allocation_count
        from public.route_bound_node_allocations a
        join public.route_hold_allocations h on h.workspace_id = a.workspace_id
          and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
          and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
          and h.resource_unit = a.resource_unit
       where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
         and a.run_id = p_run_id and a.lane_id = p_lane_id
         and a.stage_generation = p_stage_generation and a.node_id = p_node_id;
      select count(*)::integer into v_movement_count
        from public.route_bound_node_allocations a
        join public.route_allocation_movements m on m.workspace_id = a.workspace_id
          and m.allocation_id = a.allocation_id
          and m.idempotency_key = 'known-not-sent:' || v_attempt.attempt_id::text || ':' || a.allocation_id::text
          and m.from_bucket = 'attempt_in_flight' and m.to_bucket = 'free_within_lane'
          and m.units = a.upper_units and m.evidence_digest = v_fault_digest
       where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
         and a.run_id = p_run_id and a.lane_id = p_lane_id
         and a.stage_generation = p_stage_generation and a.node_id = p_node_id;
      if v_allocation_count < 1 then raise exception 'EXPIRED_EXECUTION_ALLOCATIONS_MISSING' using errcode = '23514'; end if;
      if v_movement_count <> v_allocation_count then
        for v_allocation in
          select a.allocation_id, a.upper_units from public.route_bound_node_allocations a
          join public.route_hold_allocations h on h.workspace_id = a.workspace_id
            and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
            and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
            and h.resource_unit = a.resource_unit
          where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
            and a.run_id = p_run_id and a.lane_id = p_lane_id
            and a.stage_generation = p_stage_generation and a.node_id = p_node_id
          order by a.allocation_id
        loop
          select coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
               - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric)
            into v_in_flight from public.route_allocation_movements m
           where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
          if v_in_flight <> v_allocation.upper_units then
            raise exception 'EXPIRED_EXECUTION_NO_SEND_ALLOCATION_NOT_IN_FLIGHT' using errcode = '23514';
          end if;
          perform private.move_route_allocation_units(
            p_workspace_id, v_allocation.allocation_id,
            'known-not-sent:' || v_attempt.attempt_id::text || ':' || v_allocation.allocation_id::text,
            'attempt_in_flight', 'free_within_lane', v_allocation.upper_units, v_fault_digest
          );
        end loop;
      end if;

      update private.execution_attempts set settlement_state = 'settled', updated_at = v_now
       where workspace_id = p_workspace_id and attempt_id = v_attempt.attempt_id;
      select coalesce(max(e.event_seq),0) + 1 into v_event_seq from private.execution_attempt_events e
       where e.workspace_id = p_workspace_id and e.attempt_id = v_attempt.attempt_id;
      if not exists (select 1 from private.execution_attempt_events e
        where e.workspace_id = p_workspace_id and e.attempt_id = v_attempt.attempt_id
          and e.event_type = 'settlement_updated' and e.reason_code = 'KNOWN_NOT_SENT_ALLOCATION_RETURNED') then
        insert into private.execution_attempt_events(
          workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
        ) values (p_workspace_id,v_attempt.attempt_id,v_event_seq,'settlement_updated',
          'known_not_sent','none','settled','KNOWN_NOT_SENT_ALLOCATION_RETURNED');
      end if;
      v_updated := v_updated + 1;
      continue;
    end if;

    select encode(extensions.digest(convert_to(jsonb_build_object(
        'schemaVersion',1,'kind','provider_exposure_retained_unknown',
        'attemptId',v_attempt.attempt_id,'executionJobId',p_execution_job_id,
        'workerId',p_worker_id,'leaseFence',p_lease_fence,
        'requestProofDigest',v_attempt.request_proof_digest,
        'observations',coalesce((select jsonb_agg(o.metadata_digest order by o.observation_seq)
          from private.execution_attempt_observations o
         where o.workspace_id = p_workspace_id and o.attempt_id = v_attempt.attempt_id),'[]'::jsonb)
      )::text,'UTF8'),'sha256'),'hex') into v_evidence_digest;

    select count(*)::integer into v_allocation_count
      from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
     where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
       and a.run_id = p_run_id and a.lane_id = p_lane_id
       and a.stage_generation = p_stage_generation and a.node_id = p_node_id;
    select count(*)::integer into v_movement_count
      from public.route_bound_node_allocations a
      join public.route_allocation_movements m on m.workspace_id = a.workspace_id
        and m.allocation_id = a.allocation_id
        and m.idempotency_key = 'provider-unknown:' || v_attempt.attempt_id::text || ':' || a.allocation_id::text
        and m.from_bucket = 'attempt_in_flight' and m.to_bucket = 'retained_unknown'
        and m.units = a.upper_units and m.evidence_digest = v_evidence_digest
     where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
       and a.run_id = p_run_id and a.lane_id = p_lane_id
       and a.stage_generation = p_stage_generation and a.node_id = p_node_id;
    if v_allocation_count < 1 then raise exception 'EXPIRED_EXECUTION_ALLOCATIONS_MISSING' using errcode = '23514'; end if;
    if v_movement_count <> v_allocation_count then
      for v_allocation in
        select a.allocation_id, a.upper_units from public.route_bound_node_allocations a
        join public.route_hold_allocations h on h.workspace_id = a.workspace_id
          and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
          and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
          and h.resource_unit = a.resource_unit
        where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
          and a.run_id = p_run_id and a.lane_id = p_lane_id
          and a.stage_generation = p_stage_generation and a.node_id = p_node_id
        order by a.allocation_id
      loop
        select coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
             - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric)
          into v_in_flight from public.route_allocation_movements m
         where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
        if v_in_flight <> v_allocation.upper_units then
          raise exception 'EXPIRED_EXECUTION_ALLOCATION_NOT_IN_FLIGHT' using errcode = '23514';
        end if;
        perform private.move_route_allocation_units(
          p_workspace_id, v_allocation.allocation_id,
          'provider-unknown:' || v_attempt.attempt_id::text || ':' || v_allocation.allocation_id::text,
          'attempt_in_flight','retained_unknown',v_allocation.upper_units,v_evidence_digest
        );
      end loop;
    end if;

    update private.execution_attempts set
      dispatch_state = case when dispatch_state in ('send_permitted','acceptance_observed') then 'unknown' else dispatch_state end,
      reason_code = case when dispatch_state in ('send_permitted','acceptance_observed')
        then 'WORKER_LEASE_EXPIRED_AFTER_SEND' else reason_code end,
      finished_at = coalesce(finished_at,v_now), settlement_state = 'pending', updated_at = v_now
     where workspace_id = p_workspace_id and attempt_id = v_attempt.attempt_id;
    if not exists (select 1 from private.execution_attempt_events e
      where e.workspace_id = p_workspace_id and e.attempt_id = v_attempt.attempt_id
        and e.event_type = 'settlement_updated' and e.reason_code = 'PROVIDER_EXPOSURE_RETAINED_UNKNOWN') then
      select coalesce(max(e.event_seq),0) + 1 into v_event_seq from private.execution_attempt_events e
       where e.workspace_id = p_workspace_id and e.attempt_id = v_attempt.attempt_id;
      insert into private.execution_attempt_events(
        workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
      ) values (p_workspace_id,v_attempt.attempt_id,v_event_seq,'settlement_updated',
        case when v_attempt.dispatch_state in ('send_permitted','acceptance_observed') then 'unknown' else v_attempt.dispatch_state end,
        v_attempt.content_state,'pending','PROVIDER_EXPOSURE_RETAINED_UNKNOWN');
    end if;
    v_updated := v_updated + 1;
  end loop;
  return v_updated;
end
$$;

create function private.reconcile_expired_execution_attempts_on_job_recovery_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.state = 'leased' and old.lease_until <= clock_timestamp()
     and new.state = 'recovery_required' and new.reason_code = 'WORKER_LEASE_EXPIRED' then
    perform private.reconcile_expired_execution_attempt_allocations_v1(
      old.workspace_id,old.execution_job_id,old.route_binding_id,old.run_id,old.lane_id,
      old.stage_generation,old.node_id,old.lease_owner,old.fence,old.lease_until
    );
  end if;
  return new;
end
$$;

alter function private.reconcile_expired_execution_attempt_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamptz)
  owner to noitra_rpc_owner;
alter function private.reconcile_expired_execution_attempts_on_job_recovery_v1()
  owner to noitra_rpc_owner;
revoke all on function private.reconcile_expired_execution_attempt_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamptz)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.reconcile_expired_execution_attempts_on_job_recovery_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.reconcile_expired_execution_attempt_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamptz)
  to noitra_rpc_owner;
grant execute on function private.reconcile_expired_execution_attempts_on_job_recovery_v1()
  to postgres;

reset role;
create trigger execution_node_attempt_exposure_recovery
  before update of state on private.execution_node_jobs
  for each row execute function private.reconcile_expired_execution_attempts_on_job_recovery_v1();
set local role noitra_rpc_owner;
revoke execute on function private.reconcile_expired_execution_attempts_on_job_recovery_v1()
  from postgres;
reset role;
commit;
