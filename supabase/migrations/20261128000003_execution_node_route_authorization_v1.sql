-- Authorize a dependent model node only after its persisted route evidence and
-- complete predecessor artifact closure are still valid under the route lease.
begin;

grant select, update on private.execution_node_route_jobs to noitra_rpc_owner;
grant select on private.calibrated_route_selections_v2, private.execution_node_jobs,
  private.execution_node_artifacts, private.execution_plan_instances,
  public.route_decisions, public.route_bindings, public.route_bound_nodes,
  public.route_binding_invalidation_events, public.runs, public.run_lanes,
  public.jobs, public.workspaces, public.memberships to noitra_rpc_owner;
grant select, insert on private.execution_node_route_job_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.authorize_execution_node_route_job_v1(
  p_worker uuid, p_workspace_id uuid, p_route_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_route_jobs%rowtype;
  v_decision public.route_decisions%rowtype;
  v_binding public.route_bindings%rowtype;
  v_bound_node public.route_bound_nodes%rowtype;
  v_selection private.calibrated_route_selections_v2%rowtype;
  v_source jsonb;
  v_search jsonb;
  v_calibrated_decision jsonb;
  v_assignment jsonb;
  v_request_binding jsonb;
  v_future_bound jsonb;
  v_classification jsonb;
  v_fit jsonb;
  v_cost jsonb;
  v_match_count integer;
  v_auth_digest text;
  v_auth_payload jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_route_job_id is null or p_fence is null or p_fence < 1 then
    raise exception 'EXECUTION_NODE_ROUTE_AUTHORIZATION_REQUEST_INVALID' using errcode='P0001';
  end if;
  select r.* into v_job from private.execution_node_route_jobs r
   where r.workspace_id=p_workspace_id and r.route_job_id=p_route_job_id for update;
  if not found then raise exception 'EXECUTION_NODE_ROUTE_JOB_UNAVAILABLE' using errcode='P0001'; end if;
  if v_job.state='authorized' and v_job.authorization_digest is not null then
    return jsonb_build_object('schemaVersion',1,'routeJobId',v_job.route_job_id,
      'authorizationDigest',v_job.authorization_digest,'state','authorized','replayed',true);
  end if;
  if v_job.state<>'leased' or v_job.lease_owner is distinct from p_worker
     or v_job.fence<>p_fence or v_job.lease_until<=clock_timestamp() then
    raise exception 'EXECUTION_NODE_ROUTE_LEASE_LOST' using errcode='P0001';
  end if;

  -- This read repeats SQL-side lane, invalidation, plan and predecessor checks.
  v_source := private.read_execution_node_route_job_v1(p_worker,p_workspace_id,p_route_job_id,p_fence);
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id=v_job.workspace_id and d.route_decision_id=v_job.route_decision_id
     and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id and d.stage_generation=v_job.stage_generation
     and d.status in ('selected','selected_approximate') and d.decision_kind='search';
  if not found then raise exception 'EXECUTION_NODE_ROUTE_DECISION_UNAVAILABLE' using errcode='P0001'; end if;
  select b.* into v_binding from public.route_bindings b
   where b.workspace_id=v_job.workspace_id and b.route_binding_id=v_job.route_binding_id
     and b.route_decision_id=v_job.route_decision_id and b.run_id=v_job.run_id
     and b.lane_id=v_job.lane_id and b.stage_generation=v_job.stage_generation;
  if not found then raise exception 'EXECUTION_NODE_ROUTE_BINDING_UNAVAILABLE' using errcode='P0001'; end if;
  select n.* into v_bound_node from public.route_bound_nodes n
   where n.workspace_id=v_job.workspace_id and n.route_binding_id=v_job.route_binding_id
     and n.run_id=v_job.run_id and n.lane_id=v_job.lane_id and n.stage_generation=v_job.stage_generation
     and n.node_id=v_job.node_id and n.execution_kind='model';
  if not found then raise exception 'EXECUTION_NODE_ROUTE_BOUND_NODE_UNAVAILABLE' using errcode='P0001'; end if;
  select s.* into v_selection from private.calibrated_route_selections_v2 s
   where s.workspace_id=v_job.workspace_id and s.route_decision_id=v_job.route_decision_id
     and s.route_binding_id=v_job.route_binding_id;
  if not found then raise exception 'EXECUTION_NODE_CALIBRATED_SELECTION_UNAVAILABLE' using errcode='P0001'; end if;

  v_search := v_selection.calibrated_search_input;
  v_calibrated_decision := v_selection.calibrated_decision;
  if v_search->>'schemaVersion' is distinct from '2'
     or v_calibrated_decision->>'schemaVersion' is distinct from '2'
     or v_calibrated_decision->>'inputDigest' is distinct from v_selection.calibrated_search_input_digest
     or v_calibrated_decision->>'digest' is distinct from v_selection.calibrated_decision_digest
     or v_selection.calibrated_binding->>'digest' is distinct from v_selection.calibrated_binding_digest
     or v_selection.calibrated_binding->>'calibratedRouteDecisionDigest' is distinct from v_selection.calibrated_decision_digest
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_search),'UTF8'),'sha256'),'hex')
          is distinct from v_selection.calibrated_search_input_digest
     or encode(extensions.digest(v_selection.canonical_decision_digest_body,'sha256'),'hex')
          is distinct from v_selection.calibrated_decision_digest
     or encode(extensions.digest(v_selection.canonical_binding_digest_body,'sha256'),'hex')
          is distinct from v_selection.calibrated_binding_digest then
    raise exception 'EXECUTION_NODE_CALIBRATED_SELECTION_INTEGRITY_FAILED' using errcode='23514';
  end if;

  if jsonb_typeof(v_calibrated_decision#>'{routeDecision,assignments}') is distinct from 'array'
     or jsonb_typeof(v_search->'requestBindings') is distinct from 'array'
     or jsonb_typeof(v_search#>'{routeInput,futureInputBounds}') is distinct from 'array'
     or jsonb_typeof(v_search#>'{routeInput,classificationReceipts}') is distinct from 'array'
     or jsonb_typeof(v_search->'tokenFitEvidence') is distinct from 'array'
     or jsonb_typeof(v_search->'costEnvelopes') is distinct from 'array' then
    raise exception 'EXECUTION_NODE_FUTURE_ROUTE_EVIDENCE_INVALID' using errcode='23514';
  end if;
  select count(*)::integer into v_match_count from jsonb_array_elements(v_calibrated_decision#>'{routeDecision,assignments}') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  if v_match_count<>1 then raise exception 'EXECUTION_NODE_ROUTE_ASSIGNMENT_CARDINALITY_INVALID' using errcode='23514'; end if;
  select item.value into v_assignment from jsonb_array_elements(v_calibrated_decision#>'{routeDecision,assignments}') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  select count(*)::integer into v_match_count from jsonb_array_elements(v_search->'requestBindings') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  if v_match_count<>1 then raise exception 'EXECUTION_NODE_ROUTE_REQUEST_BINDING_CARDINALITY_INVALID' using errcode='23514'; end if;
  select item.value into v_request_binding from jsonb_array_elements(v_search->'requestBindings') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  select count(*)::integer into v_match_count from jsonb_array_elements(v_search#>'{routeInput,futureInputBounds}') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  if v_match_count<>1 then raise exception 'EXECUTION_NODE_FUTURE_BOUND_CARDINALITY_INVALID' using errcode='23514'; end if;
  select item.value into v_future_bound from jsonb_array_elements(v_search#>'{routeInput,futureInputBounds}') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  select count(*)::integer into v_match_count from jsonb_array_elements(v_search#>'{routeInput,classificationReceipts}') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  if v_match_count<>1 then raise exception 'EXECUTION_NODE_CLASSIFICATION_CARDINALITY_INVALID' using errcode='23514'; end if;
  select item.value into v_classification from jsonb_array_elements(v_search#>'{routeInput,classificationReceipts}') item(value)
   where item.value->>'nodeId'=v_job.node_id;
  if v_assignment is null or v_request_binding is null or v_future_bound is null or v_classification is null
     or v_request_binding ? 'requestPayloadDigest'
     or v_request_binding->>'futureInputBoundDigest' is distinct from v_future_bound#>>'{bound,digest}'
     or v_classification#>>'{receipt,futureInputBoundDigest}' is distinct from v_future_bound#>>'{bound,digest}'
     or v_assignment->>'optionId' is distinct from v_request_binding->>'optionId'
     or v_assignment->>'optionId' is distinct from v_bound_node.route_option_id
     or v_request_binding->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_request_binding->>'routeRevision' is distinct from v_bound_node.route_revision
     or v_request_binding->>'adapterRevision' is distinct from v_bound_node.bound_node->>'adapterRevision'
     or v_request_binding->>'deploymentRevisionId' is distinct from v_bound_node.deployment_revision_id::text
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_future_bound->'bound' - 'digest'),'UTF8'),'sha256'),'hex')
          is distinct from v_future_bound#>>'{bound,digest}'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_classification->'receipt' - 'digest'),'UTF8'),'sha256'),'hex')
          is distinct from v_classification#>>'{receipt,digest}' then
    raise exception 'EXECUTION_NODE_FUTURE_ROUTE_EVIDENCE_MISMATCH' using errcode='23514';
  end if;
  select count(*)::integer into v_match_count from jsonb_array_elements(v_search->'tokenFitEvidence') item(value)
   where item.value->>'futureInputBoundDigest'=v_future_bound#>>'{bound,digest}'
     and item.value->>'digest'=any(v_selection.token_fit_evidence_digests);
  if v_match_count<>1 then raise exception 'EXECUTION_NODE_FUTURE_FIT_CARDINALITY_INVALID' using errcode='23514'; end if;
  select item.value into v_fit from jsonb_array_elements(v_search->'tokenFitEvidence') item(value)
   where item.value->>'futureInputBoundDigest'=v_future_bound#>>'{bound,digest}'
     and item.value->>'digest'=any(v_selection.token_fit_evidence_digests);
  if v_fit is null or v_fit->>'profileDigest' is distinct from v_request_binding->>'profileDigest'
     or v_fit->>'routeRevision' is distinct from v_request_binding->>'routeRevision'
     or v_fit->>'adapterRevision' is distinct from v_request_binding->>'adapterRevision'
     or v_fit->>'deploymentRevisionId' is distinct from v_request_binding->>'deploymentRevisionId'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_fit - 'digest'),'UTF8'),'sha256'),'hex')
          is distinct from v_fit->>'digest' then
    raise exception 'EXECUTION_NODE_FUTURE_TOKEN_FIT_UNAVAILABLE' using errcode='23514';
  end if;
  select count(*)::integer into v_match_count from jsonb_array_elements(v_search->'costEnvelopes') item(value)
   where item.value->>'optionId'=v_assignment->>'optionId'
     and item.value->>'tokenFitEvidenceDigest'=v_fit->>'digest'
     and item.value->>'digest'=any(v_selection.cost_envelope_digests);
  if v_match_count<>1 then raise exception 'EXECUTION_NODE_ROUTE_COST_CARDINALITY_INVALID' using errcode='23514'; end if;
  select item.value into v_cost from jsonb_array_elements(v_search->'costEnvelopes') item(value)
   where item.value->>'optionId'=v_assignment->>'optionId'
     and item.value->>'tokenFitEvidenceDigest'=v_fit->>'digest'
     and item.value->>'digest'=any(v_selection.cost_envelope_digests);
  if v_cost is null or v_cost->>'routeBindingDigest' is distinct from v_binding.binding_digest then
    raise exception 'EXECUTION_NODE_ROUTE_COST_ENVELOPE_UNAVAILABLE' using errcode='23514';
  end if;
  if encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_cost - 'digest'),'UTF8'),'sha256'),'hex')
       is distinct from v_cost->>'digest' then
    raise exception 'EXECUTION_NODE_ROUTE_COST_DIGEST_INVALID' using errcode='23514';
  end if;
  if exists(select 1 from public.route_binding_invalidation_events x
      where x.workspace_id=v_job.workspace_id and x.route_binding_id=v_job.route_binding_id
        and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id and x.stage_generation=v_job.stage_generation)
     or not private.execution_node_route_predecessors_ready_v1(v_job.workspace_id,v_job.plan_execution_id,
       v_job.run_id,v_job.lane_id,v_job.stage_generation,v_job.depends_on) then
    raise exception 'EXECUTION_NODE_ROUTE_AUTHORITY_REVOKED' using errcode='P0001';
  end if;

  v_auth_payload := jsonb_build_object('schemaVersion',1,'routeJobId',v_job.route_job_id,
    'executionJobId',v_job.execution_job_id,'workspaceId',v_job.workspace_id,'runId',v_job.run_id,
    'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,'nodeId',v_job.node_id,
    'routeDecisionDigest',v_decision.route_decision_digest,'routeBindingDigest',v_binding.binding_digest,
    'calibratedSearchInputDigest',v_selection.calibrated_search_input_digest,
    'calibratedDecisionDigest',v_selection.calibrated_decision_digest,
    'calibratedBindingDigest',v_selection.calibrated_binding_digest,
    'futureInputBoundDigest',v_future_bound#>>'{bound,digest}',
    'classificationEnvelopeDigest',v_classification#>>'{receipt,digest}',
    'tokenFitEvidenceDigest',v_fit->>'digest','costEnvelopeDigest',v_cost->>'digest',
    'predecessorArtifacts',v_source->'predecessorArtifacts');
  v_auth_digest := encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_auth_payload),'UTF8'),'sha256'),'hex');
  update private.execution_node_route_jobs set state='authorized',authorization_digest=v_auth_digest,
    lease_owner=null,lease_until=null,finished_at=clock_timestamp(),reason_code=null
   where workspace_id=v_job.workspace_id and route_job_id=v_job.route_job_id
     and state='leased' and lease_owner=p_worker and fence=p_fence;
  if not found then raise exception 'EXECUTION_NODE_ROUTE_LEASE_LOST' using errcode='P0001'; end if;
  insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence)
   values(v_job.workspace_id,v_job.route_job_id,v_job.run_id,'authorized',p_fence);
  return jsonb_build_object('schemaVersion',1,'routeJobId',v_job.route_job_id,
    'authorizationDigest',v_auth_digest,'state','authorized','replayed',false);
end
$$;

alter function private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,service_role,noitra_web,noitra_registry_operator;
grant execute on function private.authorize_execution_node_route_job_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
