-- Build the quote-time, secret-free authority snapshot for one exact Work BYOK
-- route. This is an authority reader only: quote creation still needs to bind
-- its result, enforce a service quota, and persist the user's exact proposal.

begin;
set local role noitra_rpc_owner;

create function private.read_work_byok_quote_authority(
  p_actor uuid,
  p_workspace_id uuid,
  p_policy_revision text,
  p_selection jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_binding_id uuid;
  v_handle_id uuid;
  v_epoch bigint;
  v_requested_model text;
  v_operation text;
  v_source jsonb;
  v_policy_id uuid;
  v_catalog_id uuid;
  v_cost_model_id uuid;
  v_profile jsonb;
  v_route_pins jsonb;
  v_result jsonb;
  v_captured_at timestamptz := statement_timestamp();
begin
  if p_actor is null or p_workspace_id is null or p_policy_revision is null
     or length(p_policy_revision) not between 1 and 128
     or p_selection is null or jsonb_typeof(p_selection) is distinct from 'object'
     or p_selection->>'kind' is distinct from 'byok_model'
     or p_selection - array['kind','credentialHandleId','credentialEpoch','bindingId','requestedModelId']::text[] <> '{}'::jsonb
     or not (p_selection ?& array['kind','credentialHandleId','credentialEpoch','bindingId','requestedModelId'])
     or coalesce(p_selection->>'credentialEpoch','') !~ '^[1-9][0-9]{0,18}$'
     or (case when coalesce(p_selection->>'credentialEpoch','') ~ '^[1-9][0-9]{0,18}$'
       then (p_selection->>'credentialEpoch')::numeric > 9223372036854775807
       else true end)
     or coalesce(p_selection->>'requestedModelId','') = ''
     or length(p_selection->>'requestedModelId') > 256
     or (p_selection->>'requestedModelId') ~ '[[:cntrl:]]' then
    raise exception 'INVALID_WORK_BYOK_SELECTION' using errcode = 'P0001';
  end if;
  v_binding_id := (p_selection->>'bindingId')::uuid;
  v_handle_id := (p_selection->>'credentialHandleId')::uuid;
  v_epoch := (p_selection->>'credentialEpoch')::bigint;
  v_requested_model := p_selection->>'requestedModelId';

  if not exists (
    select 1 from public.workspaces w
    join public.memberships m on m.workspace_id = w.id and m.user_id = p_actor
    join public.mode_entitlements e on e.workspace_id = w.id and e.kind = 'work' and e.enabled
    where w.id = p_workspace_id and w.state = 'active' and m.state = 'active'
      and m.role in ('owner','admin','member')
  ) then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;

  select b.operation into v_operation
    from public.registry_effective_route_bindings b
   where b.workspace_id = p_workspace_id and b.binding_id = v_binding_id
     and b.owner_id = p_actor and b.credential_handle_id = v_handle_id
     and b.credential_epoch = v_epoch;
  if v_operation is null then raise exception 'BYOK_ROUTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001'; end if;

  select private.read_byok_route_authority_source(p_actor, p_workspace_id, v_binding_id, v_operation)
    into v_source;
  if v_source->>'workspaceId' is distinct from p_workspace_id::text
     or v_source->>'ownerId' is distinct from p_actor::text
     or v_source->>'bindingId' is distinct from v_binding_id::text
     or v_source->>'requestedModelId' is distinct from v_requested_model
     or v_source#>>'{credentialHandle,id}' is distinct from v_handle_id::text
     or v_source#>>'{credentialHandle,epoch}' is distinct from v_epoch::text then
    raise exception 'WORK_BYOK_SELECTION_NOT_CURRENT' using errcode = 'P0001';
  end if;

  select policy.id, catalog.id, cost_model.cost_model_revision_id
    into v_policy_id, v_catalog_id, v_cost_model_id
    from public.policy_revisions policy
    join public.routing_policy_profiles profile on profile.policy_revision_id = policy.id
    join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
      and catalog.policy_revision_id = policy.id
    join public.routing_cost_model_revisions cost_model
      on cost_model.cost_model_revision_id = profile.cost_model_revision_id
     and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
     and cost_model.revision = profile.cost_model_revision
   where policy.revision = p_policy_revision and policy.state = 'approved'
     and profile.route_policy->>'revision' = policy.revision
     and catalog.expires_at > v_captured_at
     and cost_model.approval_state = 'approved'
     and private.valid_route_cost_model_v1(cost_model.cost_model);
  if v_policy_id is null then raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select private.read_pinned_route_policy_profile(jsonb_build_object(
    'routingPolicyRevisionId', v_policy_id,
    'catalogSnapshotId', v_catalog_id,
    'costModelRevisionId', v_cost_model_id
  )) into v_profile;
  if v_profile is null or v_profile->>'policyRevisionId' is distinct from v_policy_id::text
     or v_profile->>'catalogSnapshotId' is distinct from v_catalog_id::text
     or v_profile->>'costModelRevisionId' is distinct from v_cost_model_id::text then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_route_pins := jsonb_build_object(
    'schemaVersion', 1,
    'mode', 'work',
    'routingPolicyRevisionId', v_policy_id,
    'catalogSnapshotId', v_catalog_id,
    'costModelRevisionId', v_cost_model_id,
    'managedPoolDeploymentIds', '[]'::jsonb,
    'managedPoolGrantPins', '[]'::jsonb,
    'workRouteSelection', p_selection,
    'baseline', jsonb_build_object(
      'deploymentRevisionId', v_source#>>'{routeBinding,deploymentRevisionId}',
      'endpointConfigId', v_source#>>'{routeBinding,endpointConfigId}',
      'upstreamRouteId', v_source#>'{routeBinding,upstreamRouteId}',
      'revisionProofDigest', v_source#>>'{routeBinding,revisionProofDigest}',
      'effectiveRegionScope', v_source#>>'{routeBinding,effectiveRegionScope}',
      'payerRef', v_source#>>'{routeBinding,payerRef}',
      'tariffRevisionId', v_source#>>'{routeBinding,tariffRevisionId}',
      'credentialHandleId', v_source#>>'{credentialHandle,id}',
      'credentialEpoch', v_source#>>'{credentialHandle,epoch}',
      'credentialEntitlementId', v_source#>>'{entitlement,id}',
      'entitlementEvidenceDigest', v_source#>>'{entitlement,evidenceDigest}',
      'configDigest', v_source#>>'{routeBinding,configDigest}',
      'policyRevisionId', v_source#>>'{routeBinding,policyRevisionId}',
      'dataPolicyDigest', v_source#>>'{routeBinding,dataPolicyDigest}'
    )
  );

  v_result := jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', p_workspace_id,
    'ownerId', p_actor,
    'capturedAt', v_captured_at,
    'routePins', v_route_pins,
    'byokSources', jsonb_build_array(v_source),
    'grantSources', '[]'::jsonb,
    'routeProfile', v_profile
  );
  if octet_length(convert_to(v_result::text, 'UTF8')) > 524288 then
    raise exception 'ROUTE_AUTHORITY_SNAPSHOT_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

alter function private.read_work_byok_quote_authority(uuid,uuid,text,jsonb) owner to noitra_rpc_owner;
revoke all on function private.read_work_byok_quote_authority(uuid,uuid,text,jsonb)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.read_work_byok_quote_authority(uuid,uuid,text,jsonb)
  to noitra_web;

reset role;
commit;
