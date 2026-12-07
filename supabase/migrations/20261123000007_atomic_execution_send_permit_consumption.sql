-- Atomically consume one issued provider-send permit and move the exact node
-- allocations into flight. A lost acknowledgement is never replayed as success.

grant select, update on private.execution_send_permits, private.execution_attempts to noitra_rpc_owner;
grant select on private.execution_node_jobs, public.workspaces, public.runs, public.memberships,
  public.run_lanes, public.jobs, public.route_binding_invalidation_events,
  public.route_bindings, public.route_decisions, public.route_bound_nodes,
  public.route_bound_node_allocations, public.route_hold_allocations, public.reservations
  to noitra_rpc_owner;
grant insert on private.execution_permit_events, private.execution_attempt_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.consume_execution_send_permit(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_permit_id uuid,
  p_attempt_id uuid,
  p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_permit private.execution_send_permits%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_allocation record;
  v_allocation_count integer := 0;
  v_ready_allocation_count integer := 0;
  v_event_seq integer;
  v_now timestamptz;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_permit_id is null
     or p_attempt_id is null or p_request_proof_digest is null
     or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  -- Lock ordering follows preparation: node lease, attempt, then permit.
  select j.* into v_job
    from private.execution_node_jobs j
    join private.execution_attempts a on a.workspace_id = j.workspace_id
      and a.route_binding_id = j.route_binding_id and a.run_id = j.run_id
      and a.lane_id = j.lane_id and a.stage_generation = j.stage_generation
      and a.node_id = j.node_id
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
     and j.execution_kind = 'model' and a.attempt_id = p_attempt_id
     and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update of j;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_lease_fence or v_job.lease_until <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update;
  if not found or v_attempt.dispatch_state <> 'send_permitted'
     or v_attempt.content_state <> 'none' or v_attempt.settlement_state <> 'unstarted'
     or v_attempt.finished_at is not null or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_digest <> p_request_proof_digest then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select p.* into v_permit from private.execution_send_permits p
   where p.workspace_id = p_workspace_id and p.permit_id = p_permit_id
     and p.attempt_id = p_attempt_id
   for update;
  if not found or v_permit.state <> 'issued'
     or v_permit.worker_id <> p_worker or v_permit.lease_fence <> p_lease_fence
     or v_permit.request_proof_digest <> p_request_proof_digest
     or v_permit.run_id <> v_job.run_id or v_permit.lane_id <> v_job.lane_id
     or v_permit.route_binding_id <> v_job.route_binding_id
     or v_permit.stage_generation <> v_job.stage_generation or v_permit.node_id <> v_job.node_id
     or v_permit.attempt_ordinal <> v_attempt.attempt_ordinal
     or v_permit.route_binding_digest <> v_attempt.route_binding_digest
     or v_permit.expires_at <= clock_timestamp()
     or v_permit.expires_at > v_attempt.deadline_at then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if v_permit.issued_at > v_now or v_permit.expires_at <= v_now
     or not exists (select 1 from public.workspaces w
       where w.id = p_workspace_id and w.state = 'active')
     or not exists (select 1 from public.runs r
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id
         and r.status in ('queued','running'))
     or not exists (select 1 from public.memberships m join public.runs r
       on r.workspace_id = m.workspace_id and r.user_id = m.user_id
       where m.workspace_id = p_workspace_id and r.id = v_job.run_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = p_workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select b.* into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_job.route_binding_id
     and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
     and b.stage_generation = v_job.stage_generation
   for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_job.route_decision_id
     and d.run_id = v_job.run_id and d.lane_id = v_job.lane_id
     and d.stage_generation = v_job.stage_generation
   for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_permit.route_binding_digest <> v_binding.binding_digest
     or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind <> 'search'
     or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_node.execution_kind <> 'model'
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_binding.binding_digest
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_binding.binding_body->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_decision.decision_input->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataClassificationDigest' is distinct from v_node.bound_node->>'dataClassificationDigest'
     or v_attempt.request_proof_body->'requiredDataClasses' is distinct from v_node.bound_node->'requiredDataClasses'
     or not exists (
       select 1 from jsonb_array_elements(
         case when jsonb_typeof(v_decision.decision_input->'classificationReceipts') = 'array'
           then v_decision.decision_input->'classificationReceipts' else '[]'::jsonb end
       ) receipt(value)
        where receipt.value->>'nodeId' = v_job.node_id
          and receipt.value#>>'{receipt,dataClassificationDigest}' = v_attempt.request_proof_body->>'dataClassificationDigest'
          and receipt.value#>'{receipt,requiredDataClasses}' = v_attempt.request_proof_body->'requiredDataClasses'
          and receipt.value#>>'{receipt,schemaVersion}' = '1'
          and receipt.value#>>'{receipt,taxonomyRevision}' = 'noitra-data-taxonomy-v1'
          and receipt.value#>>'{receipt,classifierRevision}' = 'noitra-provider-text-rules-v1'
          and private.is_canonical_data_class_set_v1(receipt.value#>'{receipt,requiredDataClasses}')
     )
     or not private.is_canonical_data_class_set_v1(v_attempt.request_proof_body->'requiredDataClasses')
     or not private.is_canonical_data_class_set_v1(v_node.bound_node->'allowedDataClasses')
     or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
       where not (v_node.bound_node->'allowedDataClasses' ? c.value)) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select count(*)::integer into v_allocation_count
    from public.route_bound_node_allocations a
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
  select count(*)::integer into v_ready_allocation_count
    from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id
      and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
      and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
      and h.resource_unit = a.resource_unit
    join public.reservations r on r.workspace_id = h.workspace_id
      and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
      and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
      and r.resource_unit = h.resource_unit
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     and r.state = 'held';
  if v_allocation_count < 1 or v_allocation_count <> v_ready_allocation_count then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  if exists (select 1 from public.route_bound_node_allocations a
      where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
        and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
        and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id)
     is not true then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  for v_allocation in
    select a.allocation_id, h.upper_units
      from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
      join public.reservations r on r.workspace_id = h.workspace_id
        and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
        and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
        and r.resource_unit = h.resource_unit
     where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
       and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
       and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
       and r.state = 'held'
     order by h.allocation_id
  loop
    v_allocation_count := v_allocation_count + 1;
    perform private.move_route_allocation_units(
      p_workspace_id, v_allocation.allocation_id,
      'permit-consume:' || p_permit_id::text || ':' || v_allocation.allocation_id::text,
      'allocated_to_nodes', 'attempt_in_flight', v_allocation.upper_units,
      v_attempt.request_proof_digest
    );
  end loop;
  if v_allocation_count < 1 then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  update private.execution_send_permits set state = 'consumed', consumed_at = v_now
   where workspace_id = p_workspace_id and permit_id = p_permit_id and state = 'issued';
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  update private.execution_attempts set settlement_state = 'reserved', updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and dispatch_state = 'send_permitted' and settlement_state = 'unstarted';
  if not found then raise exception 'EXECUTION_ATTEMPT_STATE_CHANGED' using errcode = '40001'; end if;

  insert into private.execution_permit_events(workspace_id,permit_id,attempt_id,state)
  values (p_workspace_id,p_permit_id,p_attempt_id,'consumed');
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'permit_consumed','send_permitted','none','reserved');

  return jsonb_build_object('schemaVersion',1,'outcome','consumed',
    'consumedAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

alter table private.execution_attempt_events drop constraint execution_attempt_events_event_type_check;
alter table private.execution_attempt_events add constraint execution_attempt_events_event_type_check
  check (event_type in ('prepared','send_permitted','permit_consumed','acceptance_observed',
    'known_not_sent','definitive_rejected','unknown','finished','candidate_staged','settlement_updated'));

revoke all on function private.consume_execution_send_permit(uuid,uuid,uuid,bigint,uuid,uuid,text)
  from public,anon,authenticated,noitra_web;
grant execute on function private.consume_execution_send_permit(uuid,uuid,uuid,bigint,uuid,uuid,text)
  to noitra_worker;
reset role;
