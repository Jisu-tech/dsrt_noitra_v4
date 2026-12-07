-- Re-read the exact current managed-pool grant for a prepared model attempt.
-- This is preflight evidence only; it does not issue a provider-send permit.

create function private.read_execution_managed_grant_authority_source(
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
  v_authority jsonb;
  v_pinned_source jsonb;
  v_current_source jsonb;
  v_grant public.registry_managed_pool_grants%rowtype;
  v_event_action text;
  v_operation text;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_EXECUTION_MANAGED_GRANT_AUTHORITY_REQUEST' using errcode = 'P0001';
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
     or v_node.credential_source_kind <> 'managed_pool_grant'
     or v_node.grant_ref is null or v_node.deployment_revision_id is null
     or v_node.credential_epoch is null
     or nullif(v_node.bound_node->>'operation', '') is null then
    raise exception 'EXECUTION_MANAGED_GRANT_NODE_UNAVAILABLE' using errcode = 'P0001';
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
     or v_attempt.request_proof_body->>'credentialSourceKind' <> 'managed_pool_grant'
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
    raise exception 'EXECUTION_MANAGED_GRANT_ATTEMPT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id = v_run.workspace_id and q.id = v_run.quote_id
     and q.user_id = v_run.user_id and q.consumed_run_id = v_run.id
   for share;
  if not found then raise exception 'EXECUTION_QUOTE_UNAVAILABLE' using errcode = 'P0001'; end if;
  v_mode := case v_run.kind when 'work' then 'work' when 'war_noitra' then 'war_noitra' else null end;
  v_authority := v_quote.pins->'routeAuthoritySource';
  if v_mode is null or jsonb_typeof(v_authority) is distinct from 'object'
     or v_authority->>'workspaceId' is distinct from v_run.workspace_id::text
     or v_authority#>>'{routePins,mode}' is distinct from v_mode
     or jsonb_typeof(v_authority->'grantSources') is distinct from 'array' then
    raise exception 'EXECUTION_MANAGED_GRANT_QUOTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select source.value into v_pinned_source
    from jsonb_array_elements(v_authority->'grantSources') source(value)
   where source.value#>>'{grant,grantId}' = v_node.grant_ref::text
     and source.value->>'workspaceId' = v_run.workspace_id::text;
  if v_pinned_source is null
     or v_pinned_source#>>'{grant,deploymentRevisionId}' is distinct from v_node.deployment_revision_id::text
     or v_pinned_source#>>'{grant,mode}' is distinct from v_mode
     or v_pinned_source#>>'{grant,policyRevisionId}' is distinct from v_authority#>>'{routePins,routingPolicyRevisionId}' then
    raise exception 'EXECUTION_MANAGED_GRANT_NOT_QUOTE_PINNED' using errcode = 'P0001';
  end if;

  select * into v_grant
    from public.registry_managed_pool_grants g
   where g.workspace_id = v_run.workspace_id and g.grant_key = v_node.grant_ref
   order by g.epoch desc limit 1 for share;
  if not found then raise exception 'EXECUTION_MANAGED_GRANT_NOT_CURRENT' using errcode = 'P0001'; end if;
  select e.action into v_event_action from public.registry_managed_pool_grant_events e
   where e.grant_key = v_grant.grant_key and e.epoch = v_grant.epoch;

  v_current_source := jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', v_run.workspace_id,
    'capturedAtUtc', clock_timestamp(),
    'grant', jsonb_build_object(
      'grantId', v_grant.grant_key,
      'deploymentRevisionId', v_grant.deployment_revision_id,
      'grantEpoch', v_grant.epoch::text,
      'payerRef', v_grant.payer_ref,
      'policyRevisionId', v_grant.policy_revision_id,
      'mode', v_grant.mode,
      'regionScope', v_grant.region_scope,
      'allowedOperations', to_jsonb(v_grant.allowed_operations),
      'allowedDataClasses', to_jsonb(v_grant.allowed_data_classes),
      'validFromUtc', v_grant.valid_from,
      'validUntilUtc', v_grant.valid_until
    ),
    'latestEpoch', v_grant.epoch::text,
    'latestState', v_grant.state,
    'latestEventAction', v_event_action
  );

  v_operation := v_node.bound_node->>'operation';
  if v_current_source->'grant' is distinct from v_pinned_source->'grant'
     or v_current_source->>'latestState' is distinct from 'active'
     or v_current_source->>'latestEventAction' is distinct from 'issued'
     or v_attempt.request_proof_body->>'operation' is distinct from v_operation
     or not exists (
       select 1 from jsonb_array_elements_text(v_current_source#>'{grant,allowedOperations}') op(value)
        where op.value = v_operation
     ) then
    raise exception 'EXECUTION_MANAGED_GRANT_NOT_CURRENT' using errcode = 'P0001';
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
    'routeAuthoritySource', v_authority,
    'requestProofBody', v_attempt.request_proof_body,
    'currentManagedGrantSource', v_current_source
  );
end
$$;

-- Apply the routine ACL while the migration runner still owns the function.
revoke all on function private.read_execution_managed_grant_authority_source(uuid,uuid,uuid,bigint,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_execution_managed_grant_authority_source(uuid,uuid,uuid,bigint,uuid)
  to noitra_worker;
alter function private.read_execution_managed_grant_authority_source(uuid,uuid,uuid,bigint,uuid)
  owner to noitra_rpc_owner;

grant select on public.quotes, public.runs, public.run_lanes, public.jobs,
  public.route_bound_nodes, public.route_binding_invalidation_events,
  public.registry_managed_pool_grants, public.registry_managed_pool_grant_events to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.execution_attempts to noitra_rpc_owner;
