-- Issue a single, short-lived provider-send permit only after rechecking the
-- current route source in the same transaction. This does not call a provider.

grant select, update on private.execution_node_jobs, private.execution_attempts to noitra_rpc_owner;
grant select, insert on private.execution_send_permits,
  private.execution_attempt_events, private.execution_permit_events to noitra_rpc_owner;
grant select on public.workspaces, public.runs, public.memberships, public.run_lanes, public.jobs,
  public.route_bindings, public.route_decisions, public.route_bound_nodes,
  public.route_binding_invalidation_events, public.route_bound_node_allocations,
  public.route_hold_allocations, public.reservations to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.issue_execution_send_permit(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_source_receipt jsonb;
  v_source_kind text;
  v_now timestamptz;
  v_expiry timestamptz;
  v_permit_id uuid;
  v_event_seq integer;
  v_allocation_count integer;
  v_ready_allocation_count integer;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  -- Match the established lock order: node lease, attempt, then source rows.
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update;
  if not found or v_attempt.dispatch_state <> 'prepared'
     or v_attempt.content_state <> 'none' or v_attempt.settlement_state <> 'unstarted'
     or v_attempt.finished_at is not null or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_digest <> p_request_proof_digest
     or exists (select 1 from private.execution_send_permits p
       where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if not exists (select 1 from public.workspaces w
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
     and b.stage_generation = v_job.stage_generation for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_job.route_decision_id
     and d.run_id = v_job.run_id and d.lane_id = v_job.lane_id
     and d.stage_generation = v_job.stage_generation for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id for share;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind <> 'search'
     or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_node.execution_kind <> 'model'
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_binding.binding_digest
     or v_attempt.request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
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
       where c.value not in ('credential_material','financial_data','health_data','personal_data','security_sensitive','workspace_private')
          or not (v_node.bound_node->'allowedDataClasses' ? c.value)) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_source_kind := v_attempt.request_proof_body->>'credentialSourceKind';
  if v_source_kind = 'byok_entitlement' then
    v_source_receipt := private.read_execution_byok_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    if v_source_receipt->>'attemptId' is distinct from p_attempt_id::text
       or v_source_receipt->>'workerId' is distinct from p_worker::text
       or v_source_receipt->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or v_source_receipt#>>'{currentByokSource,routeBinding,dataPolicyDigest}'
         is distinct from v_attempt.request_proof_body->>'dataPolicyDigest' then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
  elsif v_source_kind = 'managed_pool_grant' then
    v_source_receipt := private.read_execution_managed_grant_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    if v_source_receipt->>'attemptId' is distinct from p_attempt_id::text
       or v_source_receipt->>'workerId' is distinct from p_worker::text
       or v_source_receipt->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or jsonb_typeof(v_source_receipt#>'{currentManagedGrantSource,grant,allowedDataClasses}') is distinct from 'array'
       or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
         where not (v_source_receipt#>'{currentManagedGrantSource,grant,allowedDataClasses}' ? c.value)) then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
  else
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

  v_now := clock_timestamp();
  if v_job.lease_until <= v_now or v_attempt.deadline_at <= v_now
     or v_node.deadline_at <= v_now then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  v_expiry := least(v_now + interval '2 seconds', v_attempt.deadline_at, v_node.deadline_at);
  if v_expiry <= v_now then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  v_permit_id := gen_random_uuid();
  insert into private.execution_send_permits(
    workspace_id,permit_id,attempt_id,run_id,lane_id,route_binding_id,stage_generation,
    node_id,attempt_ordinal,worker_id,lease_fence,request_proof_digest,route_binding_digest,
    issued_at,expires_at
  ) values (
    p_workspace_id,v_permit_id,p_attempt_id,v_job.run_id,v_job.lane_id,v_job.route_binding_id,
    v_job.stage_generation,v_job.node_id,v_attempt.attempt_ordinal,p_worker,p_lease_fence,
    v_attempt.request_proof_digest,v_attempt.route_binding_digest,v_now,v_expiry
  );
  update private.execution_attempts set dispatch_state = 'send_permitted',
    settlement_state = 'reserved',updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and dispatch_state = 'prepared' and settlement_state = 'unstarted';
  if not found then raise exception 'EXECUTION_ATTEMPT_STATE_CHANGED' using errcode = '40001'; end if;

  insert into private.execution_permit_events(workspace_id,permit_id,attempt_id,state)
    values (p_workspace_id,v_permit_id,p_attempt_id,'issued');
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'send_permitted','send_permitted','none','reserved');

  return jsonb_build_object('schemaVersion',1,'outcome','issued','permit',jsonb_build_object(
    'schemaVersion',1,'permitId',v_permit_id,'attemptId',p_attempt_id,
    'workspaceId',p_workspace_id,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'nodeId',v_job.node_id,'bindingGeneration',v_job.stage_generation,
    'attemptOrdinal',v_attempt.attempt_ordinal,'workerId',p_worker,
    'leaseFence',v_job.fence::text,'requestProofDigest',v_attempt.request_proof_digest,
    'routeBindingDigest',v_attempt.route_binding_digest,'state','issued',
    'issuedAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAtUtc',to_char(v_expiry at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
end
$$;

alter function private.issue_execution_send_permit(uuid,uuid,uuid,bigint,uuid,text) owner to noitra_rpc_owner;
revoke all on function private.issue_execution_send_permit(uuid,uuid,uuid,bigint,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.issue_execution_send_permit(uuid,uuid,uuid,bigint,uuid,text)
  to noitra_worker;
reset role;
