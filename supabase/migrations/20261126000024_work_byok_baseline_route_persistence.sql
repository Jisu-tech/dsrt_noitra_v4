-- Atomically persist a plan-free Work/raw BYOK baseline decision, binding,
-- exact held-resource allocations and execution outbox under its route lease.
begin;
set local role noitra_rpc_owner;

grant select, insert on public.route_decisions, public.route_bindings, public.route_bound_nodes,
  public.route_hold_allocations, public.route_bound_node_allocations,
  public.route_allocation_movements to noitra_rpc_owner;
grant select, insert on private.route_execution_outbox, private.routing_job_events to noitra_rpc_owner;
grant select, update on private.routing_jobs to noitra_rpc_owner;
grant select, update on public.jobs, public.budget_accounts, public.reservations to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.workspaces, public.memberships,
  public.route_binding_invalidation_events, public.deployment_revisions, public.route_controls,
  public.registry_route_health, public.registry_capability_revisions, public.catalog_snapshots,
  public.tariff_revisions to noitra_rpc_owner;
grant execute on function private.move_route_allocation_units(uuid,uuid,text,text,text,bigint,text)
  to noitra_rpc_owner;

create function private.persist_work_byok_baseline_route_selection_v1(
  p_worker uuid,p_workspace_id uuid,p_routing_job_id uuid,p_fence bigint,p_command jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.routing_jobs%rowtype;
  v_run public.runs%rowtype;
  v_decision public.route_decisions%rowtype;
  v_source jsonb;
  v_economics jsonb;
  v_contract jsonb;
  v_cost jsonb;
  v_input jsonb;
  v_decision_body jsonb;
  v_binding jsonb;
  v_input_bytes bytea;
  v_decision_bytes bytea;
  v_decision_digest_body_bytes bytea;
  v_binding_bytes bytea;
  v_allocation_bytes bytea;
  v_contract_bytes bytea;
  v_cost_bytes bytea;
  v_decision_id uuid;
  v_binding_id uuid;
  v_binding_digest text;
  v_decision_digest text;
  v_decision_body_digest text;
  v_input_digest text;
  v_allocation_digest text;
  v_contract_digest text;
  v_cost_digest text;
  v_route_decision_id uuid;
  v_route_binding_id uuid;
  v_outbox_id uuid;
  v_node jsonb;
  v_line jsonb;
  v_row record;
  v_count integer;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null or p_fence is null or p_fence < 1
     or jsonb_typeof(p_command) is distinct from 'object' or p_command->>'schemaVersion' is distinct from '1'
     or p_command->>'decisionKind' is distinct from 'baseline' or p_command->>'mode' is distinct from 'work'
     or p_command->>'laneKind' is distinct from 'raw' or p_command->>'status' is distinct from 'selected'
     or p_command->>'selectionBasis' is distinct from 'pinned_baseline'
     or p_command->>'routingJobId' is distinct from p_routing_job_id::text
     or p_command->>'workspaceId' is distinct from p_workspace_id::text
     or p_command->>'leaseFence' is distinct from p_fence::text
     or jsonb_typeof(p_command->'decisionInput') is distinct from 'object'
     or jsonb_typeof(p_command->'decisionBody') is distinct from 'object'
     or jsonb_typeof(p_command->'bindingBody') is distinct from 'object'
     or jsonb_typeof(p_command->'baselineContract') is distinct from 'object'
     or jsonb_typeof(p_command->'routeCostEnvelope') is distinct from 'object'
     or jsonb_typeof(p_command->'allocations') is distinct from 'array'
     or jsonb_array_length(p_command->'allocations') <> 4 then
    raise exception 'INVALID_WORK_BYOK_BASELINE_ROUTE_COMMAND' using errcode = 'P0001';
  end if;

  v_input := p_command->'decisionInput';
  v_decision_body := p_command->'decisionBody';
  v_binding := p_command->'bindingBody';
  v_contract := p_command->'baselineContract';
  v_cost := p_command->'routeCostEnvelope';
  v_input_bytes := decode(p_command->>'canonicalInputBase64','base64');
  v_decision_bytes := decode(p_command->>'canonicalDecisionBase64','base64');
  v_decision_digest_body_bytes := decode(p_command->>'canonicalDecisionDigestBodyBase64','base64');
  v_binding_bytes := decode(p_command->>'canonicalBindingBase64','base64');
  v_allocation_bytes := decode(p_command->>'canonicalAllocationSetBase64','base64');
  v_contract_bytes := decode(p_command->>'canonicalBaselineContractBodyBase64','base64');
  v_cost_bytes := decode(p_command->>'canonicalRouteCostEnvelopeBodyBase64','base64');
  v_input_digest := p_command->>'inputDigest';
  v_decision_digest := p_command->>'decisionDigest';
  v_decision_body_digest := p_command->>'routeDecisionDigest';
  v_binding_digest := p_command->>'bindingDigest';
  v_allocation_digest := p_command->>'allocationSetDigest';
  v_contract_digest := p_command->>'baselineContractDigest';
  v_cost_digest := p_command->>'routeCostEnvelopeDigest';
  v_decision_id := (p_command->>'routeDecisionId')::uuid;
  v_binding_id := (p_command->>'routeBindingId')::uuid;
  if v_input_bytes is null or v_decision_bytes is null or v_decision_digest_body_bytes is null
     or v_binding_bytes is null or v_allocation_bytes is null or v_contract_bytes is null or v_cost_bytes is null
     or encode(extensions.digest(v_input_bytes,'sha256'),'hex') is distinct from v_input_digest
     or convert_from(v_input_bytes,'UTF8')::jsonb is distinct from v_input
     or encode(extensions.digest(v_decision_bytes,'sha256'),'hex') is distinct from v_decision_digest
     or convert_from(v_decision_bytes,'UTF8')::jsonb is distinct from v_decision_body
     or encode(extensions.digest(v_decision_digest_body_bytes,'sha256'),'hex') is distinct from v_decision_body_digest
     or convert_from(v_decision_digest_body_bytes,'UTF8')::jsonb is distinct from v_decision_body - 'digest'
     or encode(extensions.digest(v_binding_bytes,'sha256'),'hex') is distinct from v_binding_digest
     or convert_from(v_binding_bytes,'UTF8')::jsonb is distinct from v_binding
     or encode(extensions.digest(v_allocation_bytes,'sha256'),'hex') is distinct from v_allocation_digest
     or convert_from(v_allocation_bytes,'UTF8')::jsonb is distinct from jsonb_build_object('schemaVersion',1,'tokensAndCharges',p_command->'allocations')
     or encode(extensions.digest(v_contract_bytes,'sha256'),'hex') is distinct from v_contract_digest
     or convert_from(v_contract_bytes,'UTF8')::jsonb is distinct from v_contract - 'digest'
     or encode(extensions.digest(v_cost_bytes,'sha256'),'hex') is distinct from v_cost_digest
     or convert_from(v_cost_bytes,'UTF8')::jsonb is distinct from v_cost - 'digest'
     or v_decision_body->>'digest' is distinct from v_decision_body_digest
     or v_binding->>'routeDecisionDigest' is distinct from v_decision_body_digest
     or v_binding->>'allocationSetDigest' is distinct from v_allocation_digest
     or p_command->>'effectiveRouteBindingDigest' is distinct from v_cost->>'effectiveRouteBindingDigest'
     or v_contract->>'digest' is distinct from v_contract_digest
     or v_cost->>'digest' is distinct from v_cost_digest
     or v_contract->>'tokenFitEvidenceDigest' is distinct from v_cost->>'tokenFitEvidenceDigest'
     or v_contract->>'routeCostEvidenceDigest' is distinct from v_cost_digest
     or v_decision_body->>'inputDigest' is distinct from v_input_digest
     or v_input->>'routeCostEnvelopeDigest' is distinct from v_cost_digest
     or v_input->>'baselineContractDigest' is distinct from v_contract_digest
     or v_input->>'effectiveRouteBindingDigest' is distinct from p_command->>'effectiveRouteBindingDigest'
     or v_input->>'allocationSetDigest' is distinct from v_allocation_digest then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_DIGEST_MISMATCH' using errcode = '23514';
  end if;

  if v_input->>'mode' is distinct from 'work' or v_input->>'lane' is distinct from 'raw'
     or v_input->>'runId' is distinct from p_command->>'runId'
     or v_input->>'laneId' is distinct from p_command->>'laneId'
     or v_input->>'stageGeneration' is distinct from p_command->>'stageGeneration'
     or v_input->>'quoteId' is distinct from v_contract->>'quoteId'
     or v_decision_body->>'status' is distinct from 'selected'
     or v_decision_body->>'reasonCode' is distinct from 'PINNED_BYOK_BASELINE'
     or jsonb_typeof(v_binding->'nodes') is distinct from 'array'
     or jsonb_array_length(v_binding->'nodes') <> 1
     or jsonb_typeof(v_binding->'tokensAndCharges') is distinct from 'array'
     or jsonb_array_length(v_binding->'tokensAndCharges') <> 4
     or jsonb_array_length(p_command->'allocations') <> 4
     or v_contract->>'schemaVersion' is distinct from '1'
     or v_contract->>'mode' is distinct from 'work' or v_contract->>'lane' is distinct from 'raw'
     or v_contract->>'workspaceId' is distinct from p_workspace_id::text
     or v_contract->>'runId' is distinct from p_command->>'runId'
     or v_contract->>'laneId' is distinct from p_command->>'laneId'
     or v_contract->>'stageGeneration' is distinct from p_command->>'stageGeneration'
     or v_contract->>'routeCostEvidenceDigest' is distinct from v_cost_digest
     or v_cost->>'schemaVersion' is distinct from '1'
     or v_cost->>'assurance' is distinct from 'published_tariff_estimate_not_provider_invoice_cap'
     or v_cost->>'effectiveRouteBindingDigest' is distinct from p_command->>'effectiveRouteBindingDigest'
     or v_cost->>'deploymentRevisionId' is distinct from v_contract#>>'{boundNode,deploymentRevisionId}'
     or v_cost->>'routeRevision' is distinct from v_contract#>>'{boundNode,routeRevision}'
     or v_cost->>'adapterRevision' is distinct from v_contract#>>'{boundNode,adapterRevision}'
     or v_cost->>'tariffRevisionId' is distinct from v_contract#>>'{boundNode,tariffRevisionId}'
     or v_cost->>'dispatchMustFinishByUtc' is distinct from v_contract->>'dispatchMustFinishByUtc'
     or coalesce(v_cost->>'estimatedProviderCostUsdMicros','') !~ '^(0|[1-9][0-9]{0,23})$'
     or coalesce(v_cost->>'validUntilUtc','') !~ '^20[0-9]{2}-' then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_SHAPE_INVALID' using errcode = '23514';
  end if;

  v_source := private.read_work_byok_baseline_route_source_v1(
    p_worker,p_workspace_id,p_routing_job_id,p_fence);
  v_economics := private.read_work_byok_baseline_economics_source_v1(
    p_worker,p_workspace_id,p_routing_job_id,p_fence);
  if v_contract->'routeAuthority' is distinct from v_source#>'{routeAuthority,byokSources,0}'
     or v_contract->'routeAdmissionPins' - 'digest' is distinct from v_source#>'{routeAuthority,routePins}'
     or v_contract->>'quoteId' is distinct from v_source->>'quoteId'
     or v_contract->>'intakeDigest' is distinct from v_source#>>'{intake,digest}'
     or v_cost->>'tariffRevisionId' is distinct from v_economics#>>'{tariffRevision,id}'
     or v_cost->>'tariffDigest' is distinct from v_economics#>>'{tariffRevision,digest}'
     or v_cost->>'billingRouteDigest' is distinct from v_economics#>>'{tariffRevision,billingRouteDigest}'
     or v_cost->>'chargeRulesDigest' is distinct from v_economics#>>'{chargeRules,digest}'
     or v_cost->>'catalogSnapshotId' is distinct from v_source#>>'{routeAuthority,routeProfile,catalogSnapshotId}'
     or v_cost->>'costModelRevision' is distinct from v_source#>>'{routeAuthority,routeProfile,costModelRevision}'
     or v_cost->>'costModelDigest' is distinct from v_source#>>'{routeAuthority,routeProfile,costModelDigest}'
     or v_cost->>'tokenFitEvidenceDigest' is distinct from v_contract->>'tokenFitEvidenceDigest'
     or (v_cost->>'estimatedProviderCostUsdMicros')::numeric >
        (select (h.value->>'reservedUnits')::numeric from jsonb_array_elements(v_source->'resourceHolds') h(value)
          where h.value->>'resourceUnit'='provider_exposure_micros')
     or (v_cost->>'validUntilUtc')::timestamptz <= v_now
     or (v_cost->>'dispatchMustFinishByUtc')::timestamptz <= v_now
     or (v_cost->>'validUntilUtc')::timestamptz <= (v_cost->>'dispatchMustFinishByUtc')::timestamptz
     or v_contract->>'intakeDigest' is distinct from v_source#>>'{intake,digest}'
     or v_contract->>'originalTaskDigest' is distinct from encode(extensions.digest(
       convert_to(v_source#>>'{intake,body,originalText}','UTF8'),'sha256'),'hex') then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_SOURCE_MISMATCH' using errcode = '23514';
  end if;

  v_node := v_binding#>'{nodes,0}';
  if v_node is distinct from v_contract->'boundNode'
     or v_node->>'executionKind' is distinct from 'model'
     or v_node->>'credentialSourceKind' is distinct from 'byok_entitlement'
     or v_node->>'deploymentRevisionId' is distinct from v_source#>>'{routeRuntime,deploymentRevisionId}'
     or v_node->>'capabilityRevisionId' is distinct from v_source#>>'{routeRuntime,capabilityRevisionId}'
     or v_node->>'routeRevision' is distinct from v_source#>>'{routeRuntime,routeRevision}'
     or v_node->>'adapterRevision' is distinct from v_source#>>'{routeRuntime,adapterRevision}'
     or v_node->>'tariffRevisionId' is distinct from v_economics#>>'{tariffRevision,id}'
     or (v_node->>'inputUpper')::numeric + (v_node->>'outputUpper')::numeric >
        (v_source#>>'{routeRuntime,contextWindowTokens}')::numeric
     or (v_node->>'outputUpper')::numeric > (v_source#>>'{routeRuntime,maxOutputTokens}')::numeric
     or (v_node->>'deadlineUtc')::timestamptz >= least(
       (v_source#>>'{routeRuntime,capabilityValidUntilUtc}')::timestamptz,
       (v_source#>>'{routeRuntime,deploymentValidUntilUtc}')::timestamptz,
       (v_source#>>'{routeRuntime,catalogValidUntilUtc}')::timestamptz,
       (v_source#>>'{routeRuntime,routeHealthValidUntilUtc}')::timestamptz,
       (v_economics#>>'{tariffRevision,validUntilUtc}')::timestamptz,
       (v_economics#>>'{tariffRevision,observedAtUtc}')::timestamptz
         + ((v_source#>>'{routeAuthority,routeProfile,routePolicy,maxTariffAgeMs}')::bigint * interval '1 millisecond'),
       (v_source#>>'{routeAuthority,byokSources,0,entitlement,validUntilUtc}')::timestamptz) then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_NODE_MISMATCH' using errcode = '23514';
  end if;

  select j.* into v_job from private.routing_jobs j
   where j.workspace_id=p_workspace_id and j.routing_job_id=p_routing_job_id for update;
  if not found or v_job.state not in ('leased','bound') or v_job.run_id is distinct from (p_command->>'runId')::uuid
     or v_job.lane_id is distinct from (p_command->>'laneId')::uuid
     or v_job.stage_generation is distinct from (p_command->>'stageGeneration')::bigint
     or v_job.plan_outbox_id is not null or v_job.plan_decision_id is not null then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_JOB_MISMATCH' using errcode = 'P0001';
  end if;

  select * into v_decision from public.route_decisions d
   where d.workspace_id=p_workspace_id and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id
     and d.stage_generation=v_job.stage_generation and d.lease_fence=p_fence;
  if found then
    select o.outbox_id into v_outbox_id from private.route_execution_outbox o
     where o.workspace_id=p_workspace_id and o.routing_job_id=p_routing_job_id
       and o.route_binding_id=v_binding_id and o.binding_digest=v_binding_digest;
    if v_decision.route_decision_id is distinct from v_decision_id
       or v_decision.route_decision_digest is distinct from v_decision_body_digest
       or v_decision.decision_kind <> 'baseline' or v_job.state <> 'bound'
       or v_job.route_decision_id is distinct from v_decision_id or v_outbox_id is null then
      raise exception 'WORK_BYOK_BASELINE_ROUTE_REPLAY_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion',1,'routeDecisionId',v_decision_id,
      'routeDecisionDigest',v_decision_body_digest,'routeBindingId',v_binding_id,
      'routeBindingDigest',v_binding_digest,'outboxId',v_outbox_id,'replayed',true);
  end if;
  if v_job.state <> 'leased' or v_job.lease_owner is distinct from p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= v_now or v_job.route_decision_id is not null then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_LEASE_LOST' using errcode = 'P0001';
  end if;

  if (select count(*) from jsonb_array_elements(p_command->'allocations') a(value)) <> 4
     or exists (
       select 1 from jsonb_array_elements(p_command->'allocations') a(value)
       left join public.budget_accounts ba on ba.workspace_id=p_workspace_id
         and ba.payer_ref=a.value->>'accountRef' and ba.resource_unit=a.value->>'resource'
         and ba.period_start=(a.value->>'windowRef')::timestamptz
       left join public.reservations r on r.workspace_id=p_workspace_id
         and r.budget_account_id=ba.id and r.run_id=v_job.run_id and r.lane_id=v_job.lane_id
         and r.resource_unit=ba.resource_unit
         and r.idempotency_key=a.value->'evidenceIds'->>0
       where ba.id is null or r.id is null or r.state <> 'held'
         or r.idempotency_key <> v_job.run_id::text || ':raw:' || r.resource_unit
         or r.reserved_units::text is distinct from a.value->>'upper'
         or a.value->>'upper' is distinct from (
           select h.value->>'reservedUnits' from jsonb_array_elements(v_source->'resourceHolds') h(value)
            where h.value->>'resourceUnit'=a.value->>'resource')
         or jsonb_array_length(a.value->'nodeAllocations') <> 1
         or a.value#>>'{nodeAllocations,0,nodeId}' is distinct from v_node->>'nodeId'
         or a.value#>>'{nodeAllocations,0,upper}' is distinct from a.value->>'upper'
     ) then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_HOLDS_MISMATCH' using errcode = '23514';
  end if;

  insert into public.route_decisions(
    workspace_id,route_decision_id,run_id,lane_id,stage_generation,plan_decision_id,
    plan_candidate_id,mode,lane_kind,plan_digest,baseline_contract_digest,
    policy_revision_id,catalog_snapshot_id,cost_model_revision_id,decision_kind,status,
    selection_basis,reason_codes,decision_input,decision_body,canonical_input,canonical_decision,
    input_digest,decision_digest,route_decision_digest,worker_id,lease_fence)
  values (p_workspace_id,v_decision_id,v_job.run_id,v_job.lane_id,v_job.stage_generation,null,null,
    'work','raw',null,v_contract_digest,(p_command->>'policyRevisionId')::uuid,
    (p_command->>'catalogSnapshotId')::uuid,(p_command->>'costModelRevisionId')::uuid,
    'baseline','selected','pinned_baseline',array['PINNED_BYOK_BASELINE'],v_input,v_decision_body,
    v_input_bytes,v_decision_bytes,v_input_digest,p_command->>'decisionDigest',v_decision_body_digest,p_worker,p_fence);

  insert into public.route_bindings(
    workspace_id,route_binding_id,route_decision_id,run_id,lane_id,stage_generation,
    binding_digest,binding_body,canonical_body,predecessor_binding_digest,
    route_decision_digest,allocation_set_digest,created_by)
  values (p_workspace_id,v_binding_id,v_decision_id,v_job.run_id,v_job.lane_id,v_job.stage_generation,
    v_binding_digest,v_binding,v_binding_bytes,null,v_decision_body_digest,v_allocation_digest,p_worker);

  insert into public.route_bound_nodes(
    workspace_id,route_binding_id,run_id,lane_id,stage_generation,node_id,node_ordinal,
    execution_kind,route_option_id,route_revision,adapter_revision,deployment_revision_id,
    capability_revision_id,tariff_revision_id,route_control_epoch,credential_source_kind,
    grant_ref,credential_epoch,local_adapter_proof_ref,local_control_epoch,attempt_max,
    input_upper,output_upper,deadline_at,required_gate_ids,bound_node)
  select p_workspace_id,v_binding_id,v_job.run_id,v_job.lane_id,v_job.stage_generation,
    n.value->>'nodeId',0,n.value->>'executionKind',n.value->>'routeOptionId',n.value->>'routeRevision',
    n.value->>'adapterRevision',(n.value->>'deploymentRevisionId')::uuid,
    (n.value->>'capabilityRevisionId')::uuid,(n.value->>'tariffRevisionId')::uuid,
    (n.value->>'routeControlEpoch')::bigint,n.value->>'credentialSourceKind',
    (n.value->>'grantRef')::uuid,(n.value->>'credentialEpoch')::bigint,null,null,
    (n.value->>'attemptMax')::smallint,n.value->>'inputUpper',n.value->>'outputUpper',
    (n.value->>'deadlineUtc')::timestamptz,array(select jsonb_array_elements_text(n.value->'requiredGateIds')),n.value
    from jsonb_array_elements(v_binding->'nodes') n(value);

  for v_line in select a.value from jsonb_array_elements(p_command->'allocations') a(value)
    order by a.value->>'accountRef' collate "C",a.value->>'resource' collate "C",a.value->>'windowRef' collate "C"
  loop
    select ba.id,r.idempotency_key,r.reserved_units into v_row
      from public.budget_accounts ba join public.reservations r
        on r.workspace_id=ba.workspace_id and r.budget_account_id=ba.id and r.resource_unit=ba.resource_unit
     where ba.workspace_id=p_workspace_id and ba.payer_ref=v_line->>'accountRef'
       and ba.resource_unit=v_line->>'resource' and ba.period_start=(v_line->>'windowRef')::timestamptz
       and r.run_id=v_job.run_id and r.lane_id=v_job.lane_id
       and r.idempotency_key=v_line->'evidenceIds'->>0 and r.state='held' for update of ba,r;
    if not found then raise exception 'WORK_BYOK_BASELINE_ROUTE_HOLD_LOST' using errcode = 'P0001'; end if;
    insert into public.route_hold_allocations(workspace_id,allocation_id,route_binding_id,run_id,lane_id,
      stage_generation,reservation_key,budget_account_id,resource_unit,window_ref,upper_units)
    values (p_workspace_id,(v_line->>'allocationId')::uuid,v_binding_id,v_job.run_id,v_job.lane_id,
      v_job.stage_generation,v_row.idempotency_key,v_row.id,v_line->>'resource',v_line->>'windowRef',(v_line->>'upper')::bigint);
    insert into public.route_bound_node_allocations(workspace_id,route_binding_id,run_id,lane_id,
      stage_generation,node_id,allocation_id,allocation_run_id,allocation_lane_id,resource_unit)
    values (p_workspace_id,v_binding_id,v_job.run_id,v_job.lane_id,v_job.stage_generation,
      v_line#>>'{nodeAllocations,0,nodeId}',(v_line->>'allocationId')::uuid,v_job.run_id,v_job.lane_id,v_line->>'resource');
    perform private.move_route_allocation_units(p_workspace_id,(v_line->>'allocationId')::uuid,
      'routebind:'||v_binding_id::text||':'||(v_line->>'allocationId'),'free_within_lane',
      'allocated_to_nodes',(v_line->>'upper')::bigint,null);
  end loop;

  update private.routing_jobs set state='bound',lease_owner=null,lease_until=null,
    route_decision_id=v_decision_id,finished_at=v_now
   where workspace_id=p_workspace_id and routing_job_id=p_routing_job_id
     and state='leased' and lease_owner=p_worker and fence=p_fence and lease_until>v_now;
  if not found then raise exception 'WORK_BYOK_BASELINE_ROUTE_LEASE_LOST' using errcode = 'P0001'; end if;
  insert into private.routing_job_events(workspace_id,routing_job_id,run_id,event_type,lease_fence)
    values (p_workspace_id,p_routing_job_id,v_job.run_id,'bound',p_fence);
  insert into private.route_execution_outbox(workspace_id,routing_job_id,route_binding_id,run_id,lane_id,
    stage_generation,binding_digest,event_type)
    values (p_workspace_id,p_routing_job_id,v_binding_id,v_job.run_id,v_job.lane_id,
      v_job.stage_generation,v_binding_digest,'route_bound') returning outbox_id into v_outbox_id;
  return jsonb_build_object('schemaVersion',1,'routeDecisionId',v_decision_id,
    'routeDecisionDigest',v_decision_body_digest,'routeBindingId',v_binding_id,
    'routeBindingDigest',v_binding_digest,'outboxId',v_outbox_id,'replayed',false);
end
$$;

alter function private.persist_work_byok_baseline_route_selection_v1(uuid,uuid,uuid,bigint,jsonb)
  owner to noitra_rpc_owner;
revoke all on function private.persist_work_byok_baseline_route_selection_v1(uuid,uuid,uuid,bigint,jsonb)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.persist_work_byok_baseline_route_selection_v1(uuid,uuid,uuid,bigint,jsonb)
  to noitra_worker;

reset role;
commit;
