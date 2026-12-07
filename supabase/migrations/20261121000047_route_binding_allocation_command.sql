-- N4-07 fenced route binding plus allocation against the existing admission holds.
-- A bound route is queued for execution but is not a provider send authorization.

create function private.persist_route_binding(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_fence bigint,
  p_binding jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
  v_decision public.route_decisions%rowtype;
  v_existing public.route_bindings%rowtype;
  v_binding_id uuid;
  v_decision_id uuid;
  v_run_id uuid;
  v_lane_id uuid;
  v_generation bigint;
  v_body jsonb;
  v_body_bytes bytea;
  v_allocation_bytes bytea;
  v_previous public.route_bindings%rowtype;
  v_row record;
  v_expected_count integer;
  v_outbox_id uuid;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_fence is null or p_fence < 1 or p_binding is null
     or jsonb_typeof(p_binding) is distinct from 'object'
     or p_binding->>'schemaVersion' is distinct from '1'
     or octet_length(convert_to(p_binding::text, 'UTF8')) > 600000 then
    raise exception 'INVALID_ROUTE_BINDING' using errcode = 'P0001';
  end if;

  if jsonb_typeof(p_binding->'bindingBody') is distinct from 'object'
     or jsonb_typeof(p_binding->'canonicalBodyBase64') is distinct from 'string'
     or jsonb_typeof(p_binding->'canonicalAllocationSetBase64') is distinct from 'string'
     or jsonb_typeof(p_binding->'bindingDigest') is distinct from 'string'
     or jsonb_typeof(p_binding->'allocationSetDigest') is distinct from 'string'
     or coalesce(p_binding->>'bindingDigest', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_binding->>'allocationSetDigest', '') !~ '^[0-9a-f]{64}$'
     or p_binding->>'routeBindingId' is null or p_binding->>'routeDecisionId' is null
     or p_binding->>'runId' is null or p_binding->>'laneId' is null
     or p_binding->>'stageGeneration' is null
     or jsonb_typeof(p_binding->'bindingBody'->'nodes') is distinct from 'array'
     or jsonb_typeof(p_binding->'bindingBody'->'tokensAndCharges') is distinct from 'array'
     or jsonb_typeof(p_binding->'bindingBody'->'qualityEvidenceRefs') is distinct from 'array'
     or jsonb_typeof(p_binding->'bindingBody'->'stageGeneration') is distinct from 'number'
     or p_binding->'bindingBody'->>'digest' is not null
     or p_binding->'bindingBody'->>'allocationSetDigest' is distinct from p_binding->>'allocationSetDigest' then
    raise exception 'INVALID_ROUTE_BINDING' using errcode = 'P0001';
  end if;

  v_binding_id := (p_binding->>'routeBindingId')::uuid;
  v_decision_id := (p_binding->>'routeDecisionId')::uuid;
  v_run_id := (p_binding->>'runId')::uuid;
  v_lane_id := (p_binding->>'laneId')::uuid;
  v_generation := (p_binding->>'stageGeneration')::bigint;
  v_body := p_binding->'bindingBody';
  v_body_bytes := decode(p_binding->>'canonicalBodyBase64', 'base64');
  v_allocation_bytes := decode(p_binding->>'canonicalAllocationSetBase64', 'base64');

  if v_generation not between 1 and 2147483647
     or jsonb_array_length(v_body->'nodes') not between 1 and 16
     or jsonb_array_length(v_body->'tokensAndCharges') not between 1 and 256
     or octet_length(v_body_bytes) not between 1 and 65536
     or octet_length(v_allocation_bytes) not between 1 and 131072
     or convert_from(v_body_bytes, 'UTF8')::jsonb is distinct from v_body
     or convert_from(v_allocation_bytes, 'UTF8')::jsonb is distinct from
        jsonb_build_object('schemaVersion', 1, 'tokensAndCharges', v_body->'tokensAndCharges')
     or encode(extensions.digest(v_allocation_bytes, 'sha256'), 'hex') <> p_binding->>'allocationSetDigest' then
    raise exception 'INVALID_ROUTE_BINDING' using errcode = 'P0001';
  end if;

  -- A committed result can be returned after a lost acknowledgement. The binding,
  -- subledger entries, job transition and outbox were committed atomically.
  select * into v_existing from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.run_id = v_run_id
     and b.lane_id = v_lane_id and b.stage_generation = v_generation;
  if found then
    if v_existing.route_binding_id <> v_binding_id
       or v_existing.route_decision_id <> v_decision_id
       or v_existing.created_by <> p_worker
       or v_existing.binding_digest <> p_binding->>'bindingDigest'
       or v_existing.binding_body <> v_body
       or v_existing.canonical_body <> v_body_bytes
       or v_existing.allocation_set_digest <> p_binding->>'allocationSetDigest'
       or not exists (
         select 1 from private.route_execution_outbox o
          where o.workspace_id = p_workspace_id and o.routing_job_id = p_routing_job_id
            and o.route_binding_id = v_binding_id and o.binding_digest = v_existing.binding_digest
       ) then
      raise exception 'ROUTE_BINDING_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion', 1, 'routeBindingId', v_existing.route_binding_id,
      'bindingDigest', v_existing.binding_digest, 'outboxId', (
        select o.outbox_id from private.route_execution_outbox o
         where o.workspace_id = p_workspace_id and o.route_binding_id = v_binding_id
      ), 'replayed', true);
  end if;

  select * into v_job from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp()
     or v_job.run_id <> v_run_id or v_job.lane_id <> v_lane_id
     or v_job.stage_generation <> v_generation or v_job.route_decision_id <> v_decision_id then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_decision_id
     and d.run_id = v_run_id and d.lane_id = v_lane_id and d.stage_generation = v_generation
   for share;
  if not found or v_decision.decision_kind <> 'search'
     or v_decision.status not in ('selected', 'selected_approximate')
     or v_decision.decision_digest is null
     or v_body->>'routeDecisionDigest' is distinct from v_decision.route_decision_digest then
    raise exception 'ROUTE_BINDING_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if v_body->>'stageGeneration' is distinct from v_generation::text
     or v_body->>'allocationSetDigest' is distinct from p_binding->>'allocationSetDigest'
     or jsonb_typeof(v_decision.decision_input->'budgetBuckets') is distinct from 'array'
     or jsonb_typeof(v_decision.decision_input->'routes') is distinct from 'array'
     or jsonb_typeof(v_decision.decision_body->'assignments') is distinct from 'array' then
    raise exception 'ROUTE_BINDING_PINS_INVALID' using errcode = 'P0001';
  end if;

  -- A sealed decision chooses the route. The persisted binding must carry its exact
  -- authorization family and epoch; a worker cannot switch a BYOK entitlement to a
  -- managed-pool grant (or substitute a different grant) after route selection.
  if jsonb_array_length(v_body->'nodes') <> jsonb_array_length(v_decision.decision_body->'assignments')
     or exists (
       select 1
         from jsonb_array_elements(v_body->'nodes') bound(value)
         left join lateral (
           select assignment.value
             from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
            where assignment.value->>'nodeId' = bound.value->>'nodeId'
         ) selected on true
         left join lateral (
           select route.value
             from jsonb_array_elements(v_decision.decision_input->'routes') route(value)
            where route.value->>'optionId' = selected.value->>'optionId'
         ) route on true
        where selected.value is null or route.value is null
           or (bound.value->>'executionKind' = 'model' and nullif(bound.value->>'operation', '') is null)
           or (bound.value->>'executionKind' = 'model' and bound.value->>'operation' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$')
           or bound.value->>'routeOptionId' is distinct from selected.value->>'optionId'
           or bound.value->>'routeRevision' is distinct from selected.value->>'routeRevision'
           or bound.value->>'executionKind' is distinct from route.value->>'executionKind'
           or bound.value->>'adapterRevision' is distinct from route.value->>'adapterRevision'
           or bound.value->>'deploymentRevisionId' is distinct from route.value->>'deploymentRevision'
           or bound.value->>'capabilityRevisionId' is distinct from route.value->>'capabilityRevision'
           or bound.value->>'tariffRevisionId' is distinct from route.value->>'tariffRevision'
           or bound.value->>'routeControlEpoch' is distinct from route.value->>'routeControlEpoch'
           or bound.value->>'credentialSourceKind' is distinct from route.value->>'credentialSourceKind'
           or bound.value->>'grantRef' is distinct from route.value->>'grantRef'
           or bound.value->>'credentialEpoch' is distinct from route.value->>'credentialEpoch'
           or bound.value->>'operation' is distinct from route.value->>'operation'
           or bound.value->>'attemptMax' is distinct from route.value->>'attemptMax'
           or bound.value->>'inputUpper' is distinct from route.value->>'inputTokenUpper'
           or bound.value->>'outputUpper' is distinct from route.value->>'outputTokenUpper'
     ) then
    raise exception 'ROUTE_BINDING_AUTHORIZATION_MISMATCH' using errcode = 'P0001';
  end if;

  -- Recompute every resource line from the selected route options. This prevents a
  -- worker from binding cheaper or larger per-node ceilings than the sealed decision.
  with selected_lines as (
    select assignment.value->>'nodeId' as node_id,
      cost.value->>'accountRef' as account_ref,
      cost.value->>'resource' as resource,
      cost.value->>'windowRef' as window_ref,
      (cost.value->>'upper')::numeric as upper_units,
      cost.value->'evidenceIds' as evidence_ids
    from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
    join jsonb_array_elements(v_decision.decision_input->'routes') route(value)
      on route.value->>'optionId' = assignment.value->>'optionId'
    cross join lateral jsonb_array_elements(route.value->'costLines') cost(value)
  ), expected as (
    select account_ref, resource, window_ref, sum(upper_units) as upper_units,
      jsonb_agg(jsonb_build_object('nodeId', node_id, 'upper', upper_units::text)
        order by node_id collate "C") as node_allocations,
      (select jsonb_agg(evidence.item order by evidence.item collate "C")
         from (
           select distinct evidence_value.value as item
             from selected_lines source
             cross join lateral jsonb_array_elements_text(source.evidence_ids) evidence_value(value)
            where source.account_ref = grouped.account_ref and source.resource = grouped.resource
              and source.window_ref = grouped.window_ref
         ) evidence) as evidence_ids
    from selected_lines grouped
    group by account_ref, resource, window_ref
  ), actual as (
    select line.value->>'accountRef' as account_ref,
      line.value->>'resource' as resource,
      line.value->>'windowRef' as window_ref,
      line.value->>'upper' as upper_text,
      line.value->'nodeAllocations' as node_allocations,
      line.value->'evidenceIds' as evidence_ids
    from jsonb_array_elements(v_body->'tokensAndCharges') line(value)
  )
  select count(*) into v_expected_count from expected;

  if exists (
    with selected_lines as (
      select assignment.value->>'nodeId' as node_id,
        cost.value->>'accountRef' as account_ref,
        cost.value->>'resource' as resource,
        cost.value->>'windowRef' as window_ref,
        (cost.value->>'upper')::numeric as upper_units,
        cost.value->'evidenceIds' as evidence_ids
      from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
      join jsonb_array_elements(v_decision.decision_input->'routes') route(value)
        on route.value->>'optionId' = assignment.value->>'optionId'
      cross join lateral jsonb_array_elements(route.value->'costLines') cost(value)
    ), expected as (
      select account_ref, resource, window_ref, sum(upper_units) as upper_units,
        jsonb_agg(jsonb_build_object('nodeId', node_id, 'upper', upper_units::text)
          order by node_id collate "C") as node_allocations,
        (select jsonb_agg(evidence.item order by evidence.item collate "C")
           from (
             select distinct evidence_value.value as item
               from selected_lines source
               cross join lateral jsonb_array_elements_text(source.evidence_ids) evidence_value(value)
              where source.account_ref = grouped.account_ref and source.resource = grouped.resource
                and source.window_ref = grouped.window_ref
           ) evidence) as evidence_ids
      from selected_lines grouped
      group by account_ref, resource, window_ref
    ), actual as (
      select line.value->>'accountRef' as account_ref,
        line.value->>'resource' as resource,
        line.value->>'windowRef' as window_ref,
        line.value->>'upper' as upper_text,
        line.value->'nodeAllocations' as node_allocations,
        line.value->'evidenceIds' as evidence_ids
      from jsonb_array_elements(v_body->'tokensAndCharges') line(value)
    )
    select 1 from actual a
    full join expected e using (account_ref, resource, window_ref)
    where a.account_ref is null or e.account_ref is null
       or a.upper_text !~ '^[1-9][0-9]{0,18}$'
       or a.upper_text::numeric > 9223372036854775807::numeric
       or a.upper_text::numeric <> e.upper_units
       or a.node_allocations is distinct from e.node_allocations
       or a.evidence_ids is distinct from e.evidence_ids
  ) or v_expected_count <> jsonb_array_length(v_body->'tokensAndCharges') then
    raise exception 'ROUTE_BINDING_RESOURCE_SET_MISMATCH' using errcode = 'P0001';
  end if;

  -- Bind each resource to the exact account, revision, and parent reservation in the
  -- route snapshot, then verify its live hold before moving capacity into allocations.
  if exists (
    select 1
      from jsonb_array_elements(v_body->'tokensAndCharges') line(value)
      left join lateral (
        select bucket.value from jsonb_array_elements(v_decision.decision_input->'budgetBuckets') bucket(value)
         where bucket.value->>'accountRef' = line.value->>'accountRef'
           and bucket.value->>'resource' = line.value->>'resource'
           and bucket.value->>'windowRef' = line.value->>'windowRef'
      ) snapshot on true
      left join public.budget_accounts account
        on account.workspace_id = p_workspace_id
       and account.id = (snapshot.value->>'budgetAccountId')::uuid
       and account.resource_unit = line.value->>'resource'
      left join public.reservations reservation
        on reservation.workspace_id = p_workspace_id
       and reservation.idempotency_key = snapshot.value->>'reservationKey'
       and reservation.run_id = v_run_id and reservation.lane_id = v_lane_id
       and reservation.budget_account_id = account.id
       and reservation.resource_unit = line.value->>'resource'
     where snapshot.value is null or account.id is null or reservation.id is null
        or account.payer_ref is distinct from line.value->>'accountRef'
        or snapshot.value->>'budgetAccountRevision' is null
        or snapshot.value->>'reservationKey' is null
        or snapshot.value->>'available' is null
        or (snapshot.value->>'available') !~ '^(0|[1-9][0-9]{0,23})$'
        or account.revision::text is distinct from snapshot.value->>'budgetAccountRevision'
        or reservation.state <> 'held'
        or account.period_start > clock_timestamp() or account.period_end <= clock_timestamp()
        or (line.value->>'upper') !~ '^[1-9][0-9]{0,18}$'
        or (line.value->>'upper')::numeric > (snapshot.value->>'available')::numeric
  ) then
    raise exception 'ROUTE_BINDING_BUDGET_SNAPSHOT_STALE' using errcode = 'P0001';
  end if;

  -- Keep the pinned account revisions stable through allocation. The movement helper
  -- separately locks each parent reservation while checking its current free balance.
  perform account.id
    from public.budget_accounts account
    join public.reservations reservation
      on reservation.workspace_id = account.workspace_id
     and reservation.budget_account_id = account.id
     and reservation.resource_unit = account.resource_unit
    join jsonb_array_elements(v_body->'tokensAndCharges') line(value) on true
    join jsonb_array_elements(v_decision.decision_input->'budgetBuckets') snapshot(value)
      on snapshot.value->>'accountRef' = line.value->>'accountRef'
     and snapshot.value->>'resource' = line.value->>'resource'
     and snapshot.value->>'windowRef' = line.value->>'windowRef'
     and snapshot.value->>'budgetAccountId' = account.id::text
     and snapshot.value->>'reservationKey' = reservation.idempotency_key
   where account.workspace_id = p_workspace_id
     and reservation.run_id = v_run_id and reservation.lane_id = v_lane_id
   order by account.id, reservation.idempotency_key
   for share of account;

  select * into v_previous from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.run_id = v_run_id and b.lane_id = v_lane_id
     and b.stage_generation < v_generation
   order by b.stage_generation desc limit 1;
  if found then
    if v_body->>'predecessorBindingDigest' is distinct from v_previous.binding_digest
       or exists (
         select 1 from public.route_bindings prior
          where prior.workspace_id = p_workspace_id and prior.run_id = v_run_id
            and prior.lane_id = v_lane_id and prior.stage_generation < v_generation
            and not exists (
              select 1 from public.route_binding_invalidation_events e
               where e.workspace_id = prior.workspace_id and e.route_binding_id = prior.route_binding_id
                 and e.run_id = prior.run_id and e.lane_id = prior.lane_id
                 and e.stage_generation = prior.stage_generation
            )
       ) then
      raise exception 'ROUTE_PREDECESSOR_NOT_INVALIDATED' using errcode = 'P0001';
    end if;
  elsif v_body ? 'predecessorBindingDigest' then
    raise exception 'ROUTE_PREDECESSOR_UNAVAILABLE' using errcode = 'P0001';
  end if;

  insert into public.route_bindings(
    workspace_id, route_binding_id, route_decision_id, run_id, lane_id, stage_generation,
    binding_digest, binding_body, canonical_body, predecessor_binding_digest,
    route_decision_digest, allocation_set_digest, created_by
  ) values (
    p_workspace_id, v_binding_id, v_decision_id, v_run_id, v_lane_id, v_generation,
    p_binding->>'bindingDigest', v_body, v_body_bytes,
    v_body->>'predecessorBindingDigest', v_decision.route_decision_digest,
    p_binding->>'allocationSetDigest', p_worker
  );

  insert into public.route_bound_nodes(
    workspace_id, route_binding_id, run_id, lane_id, stage_generation,
    node_id, node_ordinal, execution_kind, route_option_id, route_revision,
    adapter_revision, deployment_revision_id, capability_revision_id, tariff_revision_id,
    route_control_epoch, credential_source_kind, grant_ref, credential_epoch, local_adapter_proof_ref,
    local_control_epoch, attempt_max, input_upper, output_upper, deadline_at,
    required_gate_ids, bound_node
  )
  select p_workspace_id, v_binding_id, v_run_id, v_lane_id, v_generation,
    node.value->>'nodeId', (node.ordinality - 1)::smallint,
    node.value->>'executionKind', node.value->>'routeOptionId', node.value->>'routeRevision',
    node.value->>'adapterRevision', nullif(node.value->>'deploymentRevisionId', '')::uuid,
    nullif(node.value->>'capabilityRevisionId', '')::uuid,
    nullif(node.value->>'tariffRevisionId', '')::uuid,
    nullif(node.value->>'routeControlEpoch', '')::bigint,
    node.value->>'credentialSourceKind',
    nullif(node.value->>'grantRef', '')::uuid,
    nullif(node.value->>'credentialEpoch', '')::bigint,
    node.value->>'localAdapterProofRef', nullif(node.value->>'localControlEpoch', '')::bigint,
    (node.value->>'attemptMax')::smallint, node.value->>'inputUpper', node.value->>'outputUpper',
    (node.value->>'deadlineUtc')::timestamptz,
    array(select jsonb_array_elements_text(node.value->'requiredGateIds')),
    node.value
  from jsonb_array_elements(v_body->'nodes') with ordinality node(value, ordinality);

  insert into public.route_hold_allocations(
    workspace_id, allocation_id, route_binding_id, run_id, lane_id, stage_generation,
    reservation_key, budget_account_id, resource_unit, window_ref, upper_units
  )
  select p_workspace_id, (line.value->>'allocationId')::uuid, v_binding_id,
    v_run_id, v_lane_id, v_generation, snapshot.value->>'reservationKey',
    (snapshot.value->>'budgetAccountId')::uuid, line.value->>'resource',
    line.value->>'windowRef', (line.value->>'upper')::bigint
  from jsonb_array_elements(v_body->'tokensAndCharges') line(value)
  join jsonb_array_elements(v_decision.decision_input->'budgetBuckets') snapshot(value)
    on snapshot.value->>'accountRef' = line.value->>'accountRef'
   and snapshot.value->>'resource' = line.value->>'resource'
   and snapshot.value->>'windowRef' = line.value->>'windowRef'
  order by line.value->>'accountRef' collate "C", line.value->>'resource' collate "C", line.value->>'windowRef' collate "C";

  insert into public.route_bound_node_allocations(
    workspace_id, route_binding_id, run_id, lane_id, stage_generation,
    node_id, allocation_id, allocation_run_id, allocation_lane_id, resource_unit, upper_units
  )
  select p_workspace_id, v_binding_id, v_run_id, v_lane_id, v_generation,
    node_allocation.value->>'nodeId', (line.value->>'allocationId')::uuid,
    v_run_id, v_lane_id, line.value->>'resource', (node_allocation.value->>'upper')::bigint
  from jsonb_array_elements(v_body->'tokensAndCharges') line(value)
  cross join lateral jsonb_array_elements(line.value->'nodeAllocations') node_allocation(value);

  for v_row in
    select (line.value->>'allocationId')::uuid as allocation_id,
      (line.value->>'upper')::bigint as upper_units
    from jsonb_array_elements(v_body->'tokensAndCharges') line(value)
    order by line.value->>'accountRef' collate "C", line.value->>'resource' collate "C", line.value->>'windowRef' collate "C"
  loop
    perform private.move_route_allocation_units(
      p_workspace_id, v_row.allocation_id,
      'routebind:' || v_binding_id::text || ':' || v_row.allocation_id::text,
      'free_within_lane', 'allocated_to_nodes', v_row.upper_units, null
    );
  end loop;

  update private.routing_jobs
     set state = 'bound', lease_owner = null, lease_until = null, finished_at = clock_timestamp()
   where workspace_id = p_workspace_id and routing_job_id = p_routing_job_id
     and state = 'leased' and lease_owner = p_worker and fence = p_fence
     and lease_until > clock_timestamp() and route_decision_id = v_decision_id;
  if not found then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;

  insert into private.routing_job_events(
    workspace_id, routing_job_id, run_id, event_type, lease_fence
  ) values (p_workspace_id, p_routing_job_id, v_run_id, 'bound', p_fence);

  insert into private.route_execution_outbox(
    workspace_id, routing_job_id, route_binding_id, run_id, lane_id,
    stage_generation, binding_digest, event_type
  ) values (
    p_workspace_id, p_routing_job_id, v_binding_id, v_run_id, v_lane_id,
    v_generation, p_binding->>'bindingDigest', 'route_bound'
  ) returning outbox_id into v_outbox_id;

  return jsonb_build_object('schemaVersion', 1, 'routeBindingId', v_binding_id,
    'bindingDigest', p_binding->>'bindingDigest', 'outboxId', v_outbox_id, 'replayed', false);
end
$$;

-- This is the only worker-facing publication command. Its nested writes share one
-- PostgreSQL transaction, so a failed binding/hold allocation cannot strand a saved
-- route decision. A retry after a lost acknowledgement replays both exact records.
create function private.persist_route_selection(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_fence bigint,
  p_decision jsonb,
  p_binding jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_decision_result jsonb;
  v_binding_result jsonb;
begin
  if p_decision is null or jsonb_typeof(p_decision) is distinct from 'object' then
    raise exception 'INVALID_ROUTE_SELECTION' using errcode = 'P0001';
  end if;

  if p_decision->>'status' = 'blocked' then
    if p_binding is not null then
      raise exception 'BLOCKED_ROUTE_MUST_NOT_HAVE_BINDING' using errcode = 'P0001';
    end if;
    v_decision_result := private.persist_route_decision(
      p_worker, p_workspace_id, p_routing_job_id, p_fence, p_decision
    );
    return jsonb_build_object('schemaVersion', 1,
      'routeDecision', v_decision_result, 'routeBinding', null);
  end if;

  if p_decision->>'status' not in ('selected', 'selected_approximate') or p_binding is null then
    raise exception 'SELECTED_ROUTE_REQUIRES_BINDING' using errcode = 'P0001';
  end if;

  v_decision_result := private.persist_route_decision(
    p_worker, p_workspace_id, p_routing_job_id, p_fence, p_decision
  );
  v_binding_result := private.persist_route_binding(
    p_worker, p_workspace_id, p_routing_job_id, p_fence, p_binding
  );
  return jsonb_build_object('schemaVersion', 1,
    'routeDecision', v_decision_result, 'routeBinding', v_binding_result);
end
$$;

revoke all on function private.persist_route_binding(uuid, uuid, uuid, bigint, jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.persist_route_selection(uuid, uuid, uuid, bigint, jsonb, jsonb)
  from public, anon, authenticated, noitra_web;
grant execute on function private.persist_route_selection(uuid, uuid, uuid, bigint, jsonb, jsonb) to noitra_worker;
alter function private.persist_route_binding(uuid, uuid, uuid, bigint, jsonb) owner to noitra_rpc_owner;
alter function private.persist_route_selection(uuid, uuid, uuid, bigint, jsonb, jsonb) owner to noitra_rpc_owner;
grant select, insert on public.route_bindings, public.route_bound_nodes,
  public.route_hold_allocations, public.route_bound_node_allocations to noitra_rpc_owner;
grant select, insert on private.route_execution_outbox, private.routing_job_events to noitra_rpc_owner;
grant select, update on private.routing_jobs to noitra_rpc_owner;
grant select on public.route_decisions, public.route_binding_invalidation_events to noitra_rpc_owner;
grant select on public.budget_accounts, public.reservations to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.persist_route_decision(uuid, uuid, uuid, bigint, jsonb) from noitra_worker;
reset role;
