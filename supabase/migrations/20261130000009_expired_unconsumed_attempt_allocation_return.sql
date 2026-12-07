-- Return node allocations when an expired worker never consumed its one-use
-- send permit. Permit consumption and the in-flight movement are atomic.
begin;

grant select, update on private.execution_attempts, private.execution_send_permits to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.execution_attempt_events to noitra_rpc_owner;
grant select, insert on private.execution_permit_events, private.execution_attempt_events to noitra_rpc_owner;
grant select on public.route_bound_node_allocations, public.route_hold_allocations,
  public.route_allocation_movements to noitra_rpc_owner;
grant select, insert on public.route_allocation_movements to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.release_unconsumed_expired_execution_allocations_v1(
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
  v_in_flight numeric;
  v_allocated numeric;
  v_digest text;
  v_seq integer;
  v_count integer := 0;
  v_now timestamptz := clock_timestamp();
  v_reason text;
begin
  if p_workspace_id is null or p_execution_job_id is null or p_route_binding_id is null
     or p_run_id is null or p_lane_id is null or p_stage_generation is null or p_stage_generation < 1
     or p_node_id is null or p_worker_id is null or p_lease_fence is null or p_lease_fence < 1
     or p_lease_until is null or p_lease_until > v_now then
    raise exception 'UNCONSUMED_EXECUTION_RECOVERY_SCOPE_INVALID' using errcode = 'P0001';
  end if;

  for v_attempt in
    select a.* from private.execution_attempts a
     where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
       and a.run_id = p_run_id and a.lane_id = p_lane_id and a.stage_generation = p_stage_generation
       and a.node_id = p_node_id and a.worker_id = p_worker_id and a.lease_fence = p_lease_fence
       and a.settlement_state in ('unstarted','reserved')
       and a.dispatch_state in ('prepared','send_permitted')
       and not exists (select 1 from private.execution_send_permits p
         where p.workspace_id = a.workspace_id and p.attempt_id = a.attempt_id and p.state = 'consumed')
     order by a.attempt_ordinal
     for update of a
  loop
    select p.* into v_permit from private.execution_send_permits p
     where p.workspace_id = p_workspace_id and p.attempt_id = v_attempt.attempt_id
       and p.worker_id = p_worker_id and p.lease_fence = p_lease_fence;
    if found then
      if v_permit.state <> 'issued' or v_permit.expires_at > v_now
         or v_attempt.dispatch_state <> 'send_permitted' then
        raise exception 'UNCONSUMED_EXECUTION_PERMIT_NOT_PROVEN_EXPIRED' using errcode = '23514';
      end if;
      v_reason := 'PERMIT_EXPIRED_UNUSED_BEFORE_SEND';
      v_digest := encode(extensions.digest(convert_to(jsonb_build_object(
        'schemaVersion',1,'kind','send_permit_expired_unused',
        'executionJobId',p_execution_job_id,'attemptId',v_attempt.attempt_id,
        'permitId',v_permit.permit_id,'workerId',p_worker_id,'leaseFence',p_lease_fence,
        'requestProofDigest',v_attempt.request_proof_digest,
        'issuedAtUtc',v_permit.issued_at,'expiresAtUtc',v_permit.expires_at,
        'expiredAtUtc',v_now
      )::text,'UTF8'),'sha256'),'hex');
      update private.execution_send_permits set state = 'expired_unused', expired_at = v_now
       where workspace_id = p_workspace_id and permit_id = v_permit.permit_id
         and state = 'issued' and expires_at <= v_now;
      if not found then raise exception 'UNCONSUMED_EXECUTION_PERMIT_STATE_CONFLICT' using errcode = '40001'; end if;
      insert into private.execution_permit_events(workspace_id,permit_id,attempt_id,state,reason_code)
      values (p_workspace_id,v_permit.permit_id,v_attempt.attempt_id,'expired_unused',v_reason);
    else
      if v_attempt.dispatch_state <> 'prepared' or v_attempt.settlement_state <> 'unstarted'
         or exists (select 1 from private.execution_send_permits p
           where p.workspace_id = p_workspace_id and p.attempt_id = v_attempt.attempt_id) then
        raise exception 'UNCONSUMED_EXECUTION_ATTEMPT_STATE_INVALID' using errcode = '23514';
      end if;
      v_reason := 'WORKER_LEASE_EXPIRED_BEFORE_PERMIT';
      v_digest := encode(extensions.digest(convert_to(jsonb_build_object(
        'schemaVersion',1,'kind','worker_lease_expired_without_send_permit',
        'executionJobId',p_execution_job_id,'attemptId',v_attempt.attempt_id,
        'workerId',p_worker_id,'leaseFence',p_lease_fence,
        'requestProofDigest',v_attempt.request_proof_digest,'leaseUntilUtc',p_lease_until
      )::text,'UTF8'),'sha256'),'hex');
    end if;

    for v_allocation in
      select a.allocation_id,a.upper_units from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
      where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
        and a.run_id = p_run_id and a.lane_id = p_lane_id
        and a.stage_generation = p_stage_generation and a.node_id = p_node_id
      order by a.allocation_id
    loop
      select coalesce(sum(m.units) filter (where m.to_bucket = 'allocated_to_nodes'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'allocated_to_nodes'),0::numeric),
             coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric)
        into v_allocated,v_in_flight from public.route_allocation_movements m
       where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
      if v_allocated = 0 and v_in_flight = 0 then
        if exists (select 1 from public.route_allocation_movements m
          where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id
            and m.idempotency_key in (
              'expired-unused-permit:' || v_attempt.attempt_id::text || ':' || v_allocation.allocation_id::text,
              'expired-before-permit:' || v_attempt.attempt_id::text || ':' || v_allocation.allocation_id::text
            ) and m.to_bucket = 'free_within_lane' and m.units = v_allocation.upper_units
              and m.evidence_digest = v_digest) then
          continue;
        end if;
        raise exception 'UNCONSUMED_EXECUTION_ALLOCATION_NOT_ALLOCATED' using errcode = '23514';
      end if;
      if v_allocated <> v_allocation.upper_units or v_in_flight <> 0 then
        raise exception 'UNCONSUMED_EXECUTION_ALLOCATION_STATE_INVALID' using errcode = '23514';
      end if;
      perform private.move_route_allocation_units(
        p_workspace_id,v_allocation.allocation_id,
        case when v_permit.permit_id is null
          then 'expired-before-permit:' || v_attempt.attempt_id::text || ':' || v_allocation.allocation_id::text
          else 'expired-unused-permit:' || v_attempt.attempt_id::text || ':' || v_allocation.allocation_id::text end,
        'allocated_to_nodes','free_within_lane',v_allocation.upper_units,v_digest
      );
    end loop;

    update private.execution_attempts set dispatch_state = 'known_not_sent',content_state = 'none',
      settlement_state = 'settled',reason_code = v_reason,finished_at = v_now,updated_at = v_now
     where workspace_id = p_workspace_id and attempt_id = v_attempt.attempt_id;
    select coalesce(max(e.event_seq),0) + 1 into v_seq from private.execution_attempt_events e
     where e.workspace_id = p_workspace_id and e.attempt_id = v_attempt.attempt_id;
    insert into private.execution_attempt_events(
      workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
    ) values (p_workspace_id,v_attempt.attempt_id,v_seq,'known_not_sent',
      'known_not_sent','none','settled',v_reason);
    insert into private.execution_attempt_events(
      workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
    ) values (p_workspace_id,v_attempt.attempt_id,v_seq + 1,'settlement_updated',
      'known_not_sent','none','settled','KNOWN_NOT_SENT_ALLOCATION_RETURNED');
    v_count := v_count + 1;
  end loop;

  -- A model node can expire before its worker prepares any attempt. In that
  -- case, no permit can exist, so the still-allocated node ceiling is unused.
  if v_count = 0 and not exists (select 1 from private.execution_attempts a
       where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
         and a.run_id = p_run_id and a.lane_id = p_lane_id and a.stage_generation = p_stage_generation
         and a.node_id = p_node_id and a.worker_id = p_worker_id and a.lease_fence = p_lease_fence
         and exists (select 1 from private.execution_send_permits p
           where p.workspace_id = a.workspace_id and p.attempt_id = a.attempt_id and p.state = 'consumed')) then
    for v_allocation in
      select a.allocation_id,a.upper_units from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
      where a.workspace_id = p_workspace_id and a.route_binding_id = p_route_binding_id
        and a.run_id = p_run_id and a.lane_id = p_lane_id
        and a.stage_generation = p_stage_generation and a.node_id = p_node_id
      order by a.allocation_id
    loop
      select coalesce(sum(m.units) filter (where m.to_bucket = 'allocated_to_nodes'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'allocated_to_nodes'),0::numeric),
             coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric)
        into v_allocated,v_in_flight from public.route_allocation_movements m
       where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
      if v_allocated = 0 and v_in_flight = 0 then continue; end if;
      if v_allocated <> v_allocation.upper_units or v_in_flight <> 0 then
        raise exception 'UNATTEMPTED_NODE_ALLOCATION_STATE_INVALID' using errcode = '23514';
      end if;
      v_digest := encode(extensions.digest(convert_to(jsonb_build_object(
        'schemaVersion',1,'kind','expired_model_node_without_attempt',
        'executionJobId',p_execution_job_id,'routeBindingId',p_route_binding_id,
        'runId',p_run_id,'laneId',p_lane_id,'stageGeneration',p_stage_generation,
        'nodeId',p_node_id,'workerId',p_worker_id,'leaseFence',p_lease_fence,
        'leaseUntilUtc',p_lease_until,'allocationId',v_allocation.allocation_id
      )::text,'UTF8'),'sha256'),'hex');
      perform private.move_route_allocation_units(
        p_workspace_id,v_allocation.allocation_id,
        'expired-before-attempt:' || p_execution_job_id::text || ':' || v_allocation.allocation_id::text,
        'allocated_to_nodes','free_within_lane',v_allocation.upper_units,v_digest
      );
    end loop;
  end if;
  return v_count;
end
$$;

create function private.release_unconsumed_expired_attempts_on_job_recovery_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.state = 'leased' and old.lease_until <= clock_timestamp()
     and new.state = 'recovery_required' and new.reason_code = 'WORKER_LEASE_EXPIRED' then
    perform private.release_unconsumed_expired_execution_allocations_v1(
      old.workspace_id,old.execution_job_id,old.route_binding_id,old.run_id,old.lane_id,
      old.stage_generation,old.node_id,old.lease_owner,old.fence,old.lease_until
    );
  end if;
  return new;
end
$$;

alter function private.release_unconsumed_expired_execution_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamptz)
  owner to noitra_rpc_owner;
alter function private.release_unconsumed_expired_attempts_on_job_recovery_v1()
  owner to noitra_rpc_owner;
revoke all on function private.release_unconsumed_expired_execution_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamptz)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.release_unconsumed_expired_attempts_on_job_recovery_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.release_unconsumed_expired_execution_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamptz)
  to noitra_rpc_owner;
grant execute on function private.release_unconsumed_expired_attempts_on_job_recovery_v1()
  to postgres;

reset role;
create trigger execution_node_attempt_pre_send_recovery
  before update of state on private.execution_node_jobs
  for each row execute function private.release_unconsumed_expired_attempts_on_job_recovery_v1();
set local role noitra_rpc_owner;
revoke execute on function private.release_unconsumed_expired_attempts_on_job_recovery_v1()
  from postgres;
reset role;
commit;
