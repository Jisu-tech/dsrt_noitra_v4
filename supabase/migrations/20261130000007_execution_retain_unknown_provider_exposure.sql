-- Move terminal provider attempts out of the in-flight bucket without releasing
-- any quota. Provider usage and tariff estimates are not billing confirmation.
begin;

grant select, update on private.execution_attempts to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.execution_send_permits,
  private.execution_attempt_observations, private.execution_attempt_events to noitra_rpc_owner;
grant insert on private.execution_attempt_events to noitra_rpc_owner;
grant select on public.route_bound_node_allocations, public.route_hold_allocations,
  public.route_allocation_movements to noitra_rpc_owner;
grant select, insert on public.route_allocation_movements to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.retain_unknown_execution_attempt_exposure_v1(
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
  v_unknown_count integer := 0;
  v_in_flight numeric;
  v_evidence_digest text;
  v_now timestamptz := clock_timestamp();
  v_event_seq integer;
  v_has_prior_transition boolean;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_UNKNOWN_EXPOSURE_RETENTION' using errcode = 'P0001';
  end if;

  select * into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.execution_kind <> 'model' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= v_now then
    raise exception 'UNKNOWN_EXPOSURE_RETENTION_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state not in ('finished','unknown','definitive_rejected')
     or v_attempt.finished_at is null
     or v_attempt.settlement_state not in ('reserved','estimated','pending') then
    raise exception 'UNKNOWN_EXPOSURE_RETENTION_ATTEMPT_MISMATCH' using errcode = 'P0001';
  end if;

  if not exists (select 1 from private.execution_send_permits p
       where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id
         and p.worker_id = p_worker and p.lease_fence = p_lease_fence
         and p.request_proof_digest = v_attempt.request_proof_digest and p.state = 'consumed')
     or exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.frame_kind = 'fault' and o.metadata#>>'{frame,retryClass}' = 'known_not_sent') then
    raise exception 'UNKNOWN_EXPOSURE_RETENTION_EVIDENCE_INVALID' using errcode = '23514';
  end if;

  select encode(extensions.digest(convert_to(jsonb_build_object(
      'schemaVersion',1,
      'kind','provider_exposure_retained_unknown',
      'attemptId',p_attempt_id,
      'executionJobId',p_execution_job_id,
      'workerId',p_worker,
      'leaseFence',p_lease_fence,
      'requestProofDigest',v_attempt.request_proof_digest,
      'observations',coalesce((select jsonb_agg(o.metadata_digest order by o.observation_seq)
        from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id),'[]'::jsonb)
    )::text,'UTF8'),'sha256'),'hex') into v_evidence_digest;

  select exists (select 1 from private.execution_attempt_events e
    where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id
      and e.event_type = 'settlement_updated'
      and e.settlement_state = 'pending'
      and e.reason_code = 'PROVIDER_EXPOSURE_RETAINED_UNKNOWN'
      and e.dispatch_state = v_attempt.dispatch_state) into v_has_prior_transition;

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
    if v_has_prior_transition then
      if not exists (select 1 from public.route_allocation_movements m
        where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id
          and m.idempotency_key = 'provider-unknown:' || p_attempt_id::text || ':' || v_allocation.allocation_id::text
          and m.from_bucket = 'attempt_in_flight' and m.to_bucket = 'retained_unknown'
          and m.units = v_allocation.upper_units and m.evidence_digest = v_evidence_digest) then
        raise exception 'UNKNOWN_EXPOSURE_RETENTION_REPLAY_MISMATCH' using errcode = '23514';
      end if;
      v_unknown_count := v_unknown_count + 1;
      continue;
    end if;

    select coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric)
      into v_in_flight
      from public.route_allocation_movements m
     where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
    if v_in_flight <> v_allocation.upper_units then
      raise exception 'UNKNOWN_EXPOSURE_ALLOCATION_NOT_IN_FLIGHT' using errcode = '23514';
    end if;

    perform private.move_route_allocation_units(
      p_workspace_id, v_allocation.allocation_id,
      'provider-unknown:' || p_attempt_id::text || ':' || v_allocation.allocation_id::text,
      'attempt_in_flight', 'retained_unknown', v_allocation.upper_units, v_evidence_digest
    );
    v_unknown_count := v_unknown_count + 1;
  end loop;

  if v_allocation_count < 1 or v_allocation_count <> v_unknown_count then
    raise exception 'UNKNOWN_EXPOSURE_ALLOCATION_MISSING' using errcode = '23514';
  end if;
  if v_has_prior_transition then
    return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,
      'settlement','pending','settlementKind','provider_exposure_pending_reconciliation',
      'allocationCount',v_allocation_count,'evidenceDigest',v_evidence_digest,'replayed',true);
  end if;

  update private.execution_attempts set settlement_state = 'pending', updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and settlement_state in ('reserved','estimated','pending');
  if not found then raise exception 'UNKNOWN_EXPOSURE_RETENTION_STATE_CONFLICT' using errcode = '40001'; end if;
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'settlement_updated',v_attempt.dispatch_state,
    v_attempt.content_state,'pending','PROVIDER_EXPOSURE_RETAINED_UNKNOWN');

  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,
    'settlement','pending','settlementKind','provider_exposure_pending_reconciliation',
    'allocationCount',v_allocation_count,'evidenceDigest',v_evidence_digest,'replayed',false);
end
$$;

alter function private.retain_unknown_execution_attempt_exposure_v1(uuid,uuid,uuid,bigint,uuid)
  owner to noitra_rpc_owner;
revoke all on function private.retain_unknown_execution_attempt_exposure_v1(uuid,uuid,uuid,bigint,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.retain_unknown_execution_attempt_exposure_v1(uuid,uuid,uuid,bigint,uuid)
  to noitra_worker;

reset role;
commit;
