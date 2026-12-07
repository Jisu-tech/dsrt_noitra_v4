-- Read the immutable V2 request/fit/cost tuple for the model node under its
-- current execution lease. This is evidence only; the send permit remains the
-- final authorization boundary.
begin;

grant select on private.calibrated_route_selections_v2 to noitra_rpc_owner;
grant select on public.route_bindings, public.route_decisions to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_execution_calibrated_route_source_v2(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_ROUTE_SOURCE_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'schemaVersion',1,'workerId',p_worker,'workspaceId',v_job.workspace_id,
    'executionJobId',v_job.execution_job_id,'routeBindingId',binding.route_binding_id,
    'routeDecisionId',binding.route_decision_id,'routeBindingDigest',binding.binding_digest,
    'runId',v_job.run_id,'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,
    'nodeId',v_job.node_id,'leaseFence',v_job.fence::text,
    'selection',jsonb_build_object(
      'searchInput',selection.calibrated_search_input,
      'searchInputDigest',selection.calibrated_search_input_digest,
      'decision',selection.calibrated_decision,
      'decisionDigest',selection.calibrated_decision_digest,
      'binding',selection.calibrated_binding,
      'bindingDigest',selection.calibrated_binding_digest,
      'tokenFitEvidenceDigests',to_jsonb(selection.token_fit_evidence_digests),
      'costEnvelopeDigests',to_jsonb(selection.cost_envelope_digests)
    )
  ) into v_source
    from public.route_bindings binding
    join public.route_decisions decision on decision.workspace_id=binding.workspace_id
      and decision.route_decision_id=binding.route_decision_id
      and decision.run_id=binding.run_id and decision.lane_id=binding.lane_id
      and decision.stage_generation=binding.stage_generation
      and decision.status in ('selected','selected_approximate')
    join private.calibrated_route_selections_v2 selection
      on selection.workspace_id=binding.workspace_id
      and selection.route_decision_id=binding.route_decision_id
      and selection.route_binding_id=binding.route_binding_id
   where binding.workspace_id=v_job.workspace_id
     and binding.route_binding_id=v_job.route_binding_id
     and binding.run_id=v_job.run_id and binding.lane_id=v_job.lane_id
     and binding.stage_generation=v_job.stage_generation;
  if v_source is null then
    raise exception 'EXECUTION_CALIBRATED_ROUTE_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_source;
end
$$;

alter function private.read_execution_calibrated_route_source_v2(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.read_execution_calibrated_route_source_v2(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_execution_calibrated_route_source_v2(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
