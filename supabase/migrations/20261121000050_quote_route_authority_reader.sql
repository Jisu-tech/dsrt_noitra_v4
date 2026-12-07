-- Read the exact immutable routing profile and currently active managed-pool
-- grant authority that a Work quote may pin. War/BYOK authority must be added only
-- from exact active handle, route-binding and positive-entitlement rows. This does not create a quote, reserve
-- capacity, or authorize a provider request.

grant select on public.workspaces, public.memberships, public.mode_entitlements,
  public.policy_revisions, public.routing_policy_profiles, public.catalog_snapshots,
  public.routing_cost_model_revisions, public.registry_managed_pool_grants,
  public.deployment_revisions to noitra_rpc_owner;

set role noitra_rpc_owner;

create function private.read_work_quote_route_authority(
  p_actor uuid,
  p_workspace_id uuid,
  p_policy_revision text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_policy_revision_id uuid;
  v_catalog_snapshot_id uuid;
  v_cost_model_revision_id uuid;
  v_profile_count integer;
  v_profile jsonb;
  v_grant record;
  v_grant_pin jsonb;
  v_grants jsonb := '[]'::jsonb;
  v_grant_sources jsonb := '[]'::jsonb;
  v_deployments uuid[] := array[]::uuid[];
  v_result jsonb;
  v_captured_at timestamptz := statement_timestamp();
begin
  if p_actor is null or p_workspace_id is null or p_policy_revision is null
     or length(p_policy_revision) not between 1 and 128 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.workspaces w
    join public.memberships m on m.workspace_id = w.id
     where w.id = p_workspace_id and w.state = 'active'
       and m.user_id = p_actor and m.state = 'active' and m.role <> 'viewer'
  ) or not exists (
    select 1 from public.mode_entitlements e
     where e.workspace_id = p_workspace_id and e.kind = 'work' and e.enabled
  ) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  select count(*)::integer into v_profile_count
    from public.policy_revisions policy
    join public.routing_policy_profiles profile on profile.policy_revision_id = policy.id
    join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
      and catalog.policy_revision_id = policy.id
    join public.routing_cost_model_revisions cost_model
      on cost_model.cost_model_revision_id = profile.cost_model_revision_id
     and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
     and cost_model.revision = profile.cost_model_revision
   where policy.revision = p_policy_revision
     and policy.state = 'approved'
     and profile.route_policy->>'revision' = policy.revision
     and catalog.expires_at > clock_timestamp()
     and cost_model.approval_state = 'approved'
     and private.valid_route_cost_model_v1(cost_model.cost_model);

  if v_profile_count <> 1 then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select policy.id, catalog.id, cost_model.cost_model_revision_id
    into v_policy_revision_id, v_catalog_snapshot_id, v_cost_model_revision_id
    from public.policy_revisions policy
    join public.routing_policy_profiles profile on profile.policy_revision_id = policy.id
    join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
      and catalog.policy_revision_id = policy.id
    join public.routing_cost_model_revisions cost_model
      on cost_model.cost_model_revision_id = profile.cost_model_revision_id
     and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
     and cost_model.revision = profile.cost_model_revision
   where policy.revision = p_policy_revision
     and policy.state = 'approved'
     and profile.route_policy->>'revision' = policy.revision
     and catalog.expires_at > clock_timestamp()
     and cost_model.approval_state = 'approved'
     and private.valid_route_cost_model_v1(cost_model.cost_model);

  for v_grant in
    select grant_row.grant_key as grant_id, grant_row.deployment_revision_id,
      grant_row.epoch, grant_row.payer_ref, grant_row.policy_revision_id,
      grant_row.mode, grant_row.region_scope, grant_row.allowed_operations,
      grant_row.allowed_data_classes, grant_row.valid_from, grant_row.valid_until
      from public.registry_managed_pool_grants grant_row
      join public.deployment_revisions deployment
        on deployment.id = grant_row.deployment_revision_id
       and deployment.catalog_snapshot_id = v_catalog_snapshot_id
     where grant_row.workspace_id = p_workspace_id
       and grant_row.policy_revision_id = v_policy_revision_id
       and grant_row.mode = 'work'
       and grant_row.state = 'active'
       and grant_row.valid_from <= clock_timestamp()
       and grant_row.valid_until > clock_timestamp()
       and not exists (
         select 1 from public.registry_managed_pool_grants newer
          where newer.grant_key = grant_row.grant_key and newer.epoch > grant_row.epoch
       )
       and exists (
         select 1 from public.registry_managed_pool_grant_events event
          where event.grant_key = grant_row.grant_key
            and event.epoch = grant_row.epoch
            and event.action = 'issued'
       )
     order by grant_row.grant_key
     for share of grant_row, deployment
  loop
    if cardinality(v_deployments) >= 128 then
      raise exception 'ROUTE_ADMITTED_POOL_TOO_LARGE' using errcode = 'P0001';
    end if;
    v_deployments := array_append(v_deployments, v_grant.deployment_revision_id);
    v_grant_pin := jsonb_build_object(
      'grantId', v_grant.grant_id,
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
    );
    v_grants := v_grants || jsonb_build_array(v_grant_pin);
    v_grant_sources := v_grant_sources || jsonb_build_array(jsonb_build_object(
      'schemaVersion', 1,
      'workspaceId', p_workspace_id,
      'capturedAtUtc', v_captured_at,
      'grant', v_grant_pin,
      'latestEpoch', v_grant.epoch::text,
      'latestState', 'active',
      'latestEventAction', 'issued'
    ));
  end loop;

  if jsonb_array_length(v_grants) = 0 then
    raise exception 'ROUTE_ADMITTED_POOL_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select private.read_pinned_route_policy_profile(jsonb_build_object(
    'routingPolicyRevisionId', v_policy_revision_id,
    'catalogSnapshotId', v_catalog_snapshot_id,
    'costModelRevisionId', v_cost_model_revision_id
  )) into v_profile;

  select coalesce(array_agg(distinct deployment_id order by deployment_id), array[]::uuid[])
    into v_deployments from unnest(v_deployments) as ids(deployment_id);

  select jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', p_workspace_id,
    'ownerId', p_actor,
    'capturedAt', v_captured_at,
    'routePins', jsonb_build_object(
      'schemaVersion', 1,
      'mode', 'work',
      'routingPolicyRevisionId', v_policy_revision_id,
      'catalogSnapshotId', v_catalog_snapshot_id,
      'costModelRevisionId', v_cost_model_revision_id,
      'managedPoolDeploymentIds', to_jsonb(v_deployments),
      'managedPoolGrantPins', v_grants,
      'baseline', null
    ),
    'byokSources', '[]'::jsonb,
    'grantSources', v_grant_sources,
    'routeProfile', v_profile
  ) into v_result;

  if octet_length(convert_to(v_result::text, 'UTF8')) > 524288 then
    raise exception 'ROUTE_AUTHORITY_SNAPSHOT_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

revoke all on function private.read_work_quote_route_authority(uuid, uuid, text)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.read_work_quote_route_authority(uuid, uuid, text)
  to noitra_web;

reset role;
