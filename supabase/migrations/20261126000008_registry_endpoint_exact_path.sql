begin;

set local role postgres;

create function private.registry_endpoint_path_valid(p_path text)
returns boolean language sql immutable set search_path = '' as $$
  select p_path is not null
    and length(p_path) between 1 and 512
    and p_path ~ '^/[A-Za-z0-9._~!$&''()*+,;=:@/-]*$'
    and position('//' in p_path) = 0
    and not exists (
      select 1 from unnest(string_to_array(p_path, '/')) as segment(value)
       where value in ('.', '..')
    )
$$;
revoke all on function private.registry_endpoint_path_valid(text) from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.registry_endpoint_path_valid(text) to noitra_rpc_owner;

alter table public.registry_endpoint_configs add column endpoint_path text;
alter table public.registry_endpoint_configs
  add constraint registry_endpoint_configs_endpoint_path_valid
  check (endpoint_path is null or private.registry_endpoint_path_valid(endpoint_path));

reset role;
set local role noitra_rpc_owner;
create or replace function private.read_execution_provider_endpoint_source(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_fence bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_ENDPOINT_SOURCE_REQUEST' using errcode = 'P0001';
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

  select jsonb_build_object(
    'schemaVersion', 1,
    'workerId', p_worker,
    'workspaceId', v_job.workspace_id,
    'executionJobId', v_job.execution_job_id,
    'routeBindingId', v_job.route_binding_id,
    'routeBindingDigest', binding.binding_digest,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation,
    'nodeId', v_job.node_id,
    'leaseFence', v_job.fence::text,
    'deploymentRevisionId', deployment.id,
    'catalogSnapshotId', catalog.id,
    'registryConfig', jsonb_strip_nulls(jsonb_build_object(
      'schemaVersion', 1,
      'configKey', endpoint.config_key,
      'providerId', endpoint.provider_id,
      'surfaceId', endpoint.surface_id,
      'endpointOrigin', endpoint.endpoint_origin,
      'endpointPath', endpoint.endpoint_path,
      'host', endpoint.host,
      'allowedPathPrefixes', to_jsonb(endpoint.allowed_path_prefixes),
      'routePolicyDigest', endpoint.route_policy_digest,
      'configDigest', endpoint.config_digest,
      'approvalState', endpoint.approval_state
    ))
  ) into v_source
    from public.runs run
    join public.workspaces workspace on workspace.id = run.workspace_id and workspace.state = 'active'
    join public.memberships membership on membership.workspace_id = run.workspace_id
      and membership.user_id = run.user_id and membership.state = 'active'
    join public.run_lanes lane on lane.workspace_id = run.workspace_id and lane.run_id = run.id
      and lane.id = v_job.lane_id and lane.status in ('queued','running')
    join public.jobs stage on stage.workspace_id = run.workspace_id and stage.run_id = run.id
      and stage.lane_id = lane.id and stage.state = 'ready' and stage.gate_state = 'execution'
    join public.quotes quote on quote.workspace_id = run.workspace_id and quote.id = run.quote_id
      and quote.user_id = run.user_id and quote.consumed_run_id = run.id
    join public.route_bindings binding on binding.workspace_id = run.workspace_id
      and binding.route_binding_id = v_job.route_binding_id and binding.run_id = run.id
      and binding.lane_id = lane.id and binding.stage_generation = v_job.stage_generation
    join public.route_decisions decision on decision.workspace_id = binding.workspace_id
      and decision.route_decision_id = binding.route_decision_id and decision.run_id = binding.run_id
      and decision.lane_id = binding.lane_id and decision.stage_generation = binding.stage_generation
      and decision.status in ('selected','selected_approximate')
    join public.route_bound_nodes node on node.workspace_id = binding.workspace_id
      and node.route_binding_id = binding.route_binding_id and node.run_id = binding.run_id
      and node.lane_id = binding.lane_id and node.stage_generation = binding.stage_generation
      and node.node_id = v_job.node_id and node.execution_kind = 'model'
    join public.deployment_revisions deployment on deployment.id = node.deployment_revision_id
      and deployment.registry_provider_id is not null and deployment.model_identity_id is not null
      and deployment.policy_revision_id = (quote.pins#>>'{routeAdmissionPins,routingPolicyRevisionId}')::uuid
      and deployment.endpoint_config_key is not null and deployment.surface_id is not null
      and deployment.lifecycle_state in ('verified','active') and deployment.valid_until > clock_timestamp()
    join public.catalog_snapshots catalog on catalog.id = deployment.catalog_snapshot_id
      and catalog.expires_at > clock_timestamp()
      and binding.binding_body->>'catalogDigest' = catalog.source_digest
      and quote.pins#>>'{routeAdmissionPins,catalogSnapshotId}' = catalog.id::text
    join public.policy_revisions policy on policy.id = deployment.policy_revision_id and policy.state = 'approved'
    join public.registry_endpoint_configs endpoint on endpoint.provider_id = deployment.registry_provider_id
      and endpoint.config_key = deployment.endpoint_config_key and endpoint.surface_id = deployment.surface_id
      and endpoint.endpoint_origin = deployment.endpoint_origin and endpoint.approval_state = 'approved'
    join public.registry_capability_revisions capability on capability.id = node.capability_revision_id
      and capability.deployment_revision_id = deployment.id and capability.state = 'active'
      and capability.policy_revision_id = deployment.policy_revision_id
      and capability.valid_until > clock_timestamp()
    join public.registry_route_health health on health.deployment_revision_id = deployment.id
      and health.state = 'healthy' and health.valid_until > clock_timestamp()
    join public.route_controls control on control.deployment_revision_id = deployment.id
      and control.enabled and control.epoch = node.route_control_epoch
   where run.workspace_id = p_workspace_id and run.id = v_job.run_id
     and run.status in ('queued','running')
     and v_job.workspace_id = run.workspace_id and v_job.lane_id = lane.id
     and not exists (
       select 1 from public.route_binding_invalidation_events invalidation
        where invalidation.workspace_id = binding.workspace_id
          and invalidation.route_binding_id = binding.route_binding_id
          and invalidation.run_id = binding.run_id and invalidation.lane_id = binding.lane_id
          and invalidation.stage_generation = binding.stage_generation
     );

  if v_source is null then
    raise exception 'EXECUTION_PROVIDER_ENDPOINT_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_source;
end
$$;

revoke all on function private.read_execution_provider_endpoint_source(uuid,uuid,uuid,bigint)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_execution_provider_endpoint_source(uuid,uuid,uuid,bigint)
  to noitra_worker;

reset role;

commit;
