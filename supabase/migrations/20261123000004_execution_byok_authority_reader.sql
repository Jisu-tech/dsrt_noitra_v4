-- Re-read current BYOK route authority for the exact active execution-node
-- lease. This remains a preflight read; a consumed permit is checked separately.

create function private.read_execution_byok_authority_source(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_fence bigint,
  p_attempt_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_quote public.quotes%rowtype;
  v_mode text;
  v_pinned_authority jsonb;
  v_pinned_byok jsonb;
  v_operation text;
  v_current_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_EXECUTION_BYOK_AUTHORITY_REQUEST' using errcode = 'P0001';
  end if;

  select * into v_job
    from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id for share;
  if not found or v_run.status not in ('queued','running')
     or not exists (select 1 from public.workspaces w
       where w.id = v_job.workspace_id and w.state = 'active')
     or not exists (select 1 from public.memberships m
       where m.workspace_id = v_job.workspace_id and m.user_id = v_run.user_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = v_job.workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = v_job.workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = v_job.workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_node from public.route_bound_nodes n
   where n.workspace_id = v_job.workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_node.execution_kind <> 'model'
     or v_node.credential_source_kind <> 'byok_entitlement'
     or v_node.grant_ref is null or v_node.deployment_revision_id is null
     or v_node.credential_epoch is null then
    raise exception 'EXECUTION_BYOK_NODE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = v_job.workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_fence
   for share;
  if not found or v_attempt.content_state <> 'none'
     or not (
       (v_attempt.dispatch_state = 'prepared' and v_attempt.settlement_state = 'unstarted')
       or (v_attempt.dispatch_state = 'send_permitted' and v_attempt.settlement_state = 'reserved'
         and exists (select 1 from private.execution_send_permits p
           where p.workspace_id = v_attempt.workspace_id and p.attempt_id = v_attempt.attempt_id
             and p.worker_id = p_worker and p.lease_fence = p_fence and p.state = 'consumed'
             and p.request_proof_digest = v_attempt.request_proof_digest
             and p.route_binding_digest = v_attempt.route_binding_digest
             and p.consumed_at is not null)))
     or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_body->>'credentialSourceKind' <> 'byok_entitlement'
     or v_attempt.request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_attempt.request_proof_body->>'credentialEpoch' <> v_node.credential_epoch::text
     or v_attempt.request_proof_body->>'deploymentRevisionId' <> v_node.deployment_revision_id::text
     or v_attempt.request_proof_body->>'attemptId' <> p_attempt_id::text
     or v_attempt.request_proof_body->>'workspaceId' <> v_job.workspace_id::text
     or v_attempt.request_proof_body->>'runId' <> v_job.run_id::text
     or v_attempt.request_proof_body->>'laneId' <> v_job.lane_id::text
     or v_attempt.request_proof_body->>'nodeId' <> v_job.node_id
     or v_attempt.request_proof_body->>'bindingGeneration' <> v_job.stage_generation::text
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_attempt.route_binding_digest then
    raise exception 'EXECUTION_BYOK_ATTEMPT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id = v_run.workspace_id and q.id = v_run.quote_id
     and q.user_id = v_run.user_id and q.consumed_run_id = v_run.id
   for share;
  if not found then raise exception 'EXECUTION_QUOTE_UNAVAILABLE' using errcode = 'P0001'; end if;
  v_mode := case v_run.kind when 'war_soul' then 'war_soul' when 'war_noitra' then 'war_noitra' else null end;
  v_pinned_authority := v_quote.pins->'routeAuthoritySource';
  if v_mode is null or jsonb_typeof(v_pinned_authority) is distinct from 'object'
     or v_pinned_authority->>'workspaceId' is distinct from v_run.workspace_id::text
     or v_pinned_authority->>'ownerId' is distinct from v_run.user_id::text
     or v_pinned_authority#>>'{routePins,mode}' is distinct from v_mode
     or jsonb_typeof(v_pinned_authority->'byokSources') is distinct from 'array'
     or jsonb_array_length(v_pinned_authority->'byokSources') <> 1
     or v_pinned_authority#>>'{routePins,baseline,credentialHandleId}' is null
     or v_pinned_authority#>>'{routePins,baseline,deploymentRevisionId}' <> v_node.deployment_revision_id::text
     or v_pinned_authority#>>'{routePins,baseline,credentialEpoch}' <> v_node.credential_epoch::text then
    raise exception 'EXECUTION_BYOK_QUOTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select source.value into v_pinned_byok
    from jsonb_array_elements(v_pinned_authority->'byokSources') source(value)
   where source.value->>'bindingId' = v_node.grant_ref::text
     and source.value->>'workspaceId' = v_run.workspace_id::text
     and source.value->>'ownerId' = v_run.user_id::text;
  if v_pinned_byok is null
     or v_pinned_byok->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_pinned_byok#>>'{routeBinding,deploymentRevisionId}' <> v_node.deployment_revision_id::text
     or v_pinned_byok#>>'{credentialHandle,id}' <> v_pinned_authority#>>'{routePins,baseline,credentialHandleId}'
     or v_pinned_byok#>>'{credentialHandle,epoch}' <> v_node.credential_epoch::text then
    raise exception 'EXECUTION_BYOK_ROUTE_NOT_QUOTE_PINNED' using errcode = 'P0001';
  end if;

  select b.operation into v_operation
    from public.registry_effective_route_bindings b
   where b.workspace_id = v_run.workspace_id and b.binding_id = v_node.grant_ref
     and b.owner_id = v_run.user_id and b.deployment_revision_id = v_node.deployment_revision_id
     and b.credential_epoch = v_node.credential_epoch
     and b.credential_handle_id = (v_pinned_authority#>>'{routePins,baseline,credentialHandleId}')::uuid;
  if v_operation is null or v_operation <> v_pinned_byok->>'operation'
     or v_attempt.request_proof_body->>'operation' is distinct from v_operation then
    raise exception 'EXECUTION_BYOK_OPERATION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_current_source := private.read_byok_route_authority_source(
    v_run.user_id, v_run.workspace_id, v_node.grant_ref, v_operation);
  if v_current_source->>'bindingId' is distinct from v_pinned_byok->>'bindingId'
     or v_current_source->>'operation' is distinct from v_pinned_byok->>'operation'
     or v_current_source->'routeBinding' is distinct from v_pinned_byok->'routeBinding'
     or v_current_source->'entitlement'->>'id' is distinct from v_pinned_byok->'entitlement'->>'id'
     or v_current_source->'entitlement'->>'evidenceDigest' is distinct from v_pinned_byok->'entitlement'->>'evidenceDigest'
     or v_current_source->'credentialHandle'->>'id' is distinct from v_pinned_byok->'credentialHandle'->>'id'
     or v_current_source->'credentialHandle'->>'epoch' is distinct from v_pinned_byok->'credentialHandle'->>'epoch'
     or v_attempt.request_proof_body->>'providerId' is distinct from v_current_source->>'providerId'
     or v_attempt.request_proof_body->>'modelIdentityId' is distinct from v_current_source->>'modelIdentityId'
     or v_attempt.request_proof_body->>'requestedModelId' is distinct from v_current_source->>'requestedModelId'
     or v_attempt.request_proof_body->>'endpointConfigDigest' is distinct from v_current_source->'routeBinding'->>'configDigest' then
    raise exception 'EXECUTION_BYOK_SOURCE_MISMATCH' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'schemaVersion', 1,
    'checkedAtUtc', v_current_source->>'capturedAtUtc',
    'workerId', p_worker,
    'workspaceId', v_job.workspace_id,
    'executionJobId', v_job.execution_job_id,
    'routeBindingId', v_job.route_binding_id,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation,
    'nodeId', v_job.node_id,
    'leaseFence', v_job.fence::text,
    'leaseUntilUtc', v_job.lease_until,
    'attemptId', v_attempt.attempt_id,
    'attemptOrdinal', v_attempt.attempt_ordinal,
    'routeBindingDigest', v_attempt.route_binding_digest,
    'mode', v_mode,
    'routeAdmissionPins', v_quote.pins->'routeAdmissionPins',
    'routeAuthoritySource', v_pinned_authority,
    'requestProofBody', v_attempt.request_proof_body,
    'currentByokSource', v_current_source
  );
end
$$;

revoke all on function private.read_execution_byok_authority_source(uuid,uuid,uuid,bigint,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_execution_byok_authority_source(uuid,uuid,uuid,bigint,uuid)
  to noitra_worker;
alter function private.read_execution_byok_authority_source(uuid,uuid,uuid,bigint,uuid)
  owner to noitra_rpc_owner;

grant select on public.quotes, public.runs, public.run_lanes, public.jobs,
  public.route_bound_nodes, public.route_binding_invalidation_events,
  public.registry_effective_route_bindings to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.execution_attempts to noitra_rpc_owner;
