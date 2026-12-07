begin;

-- Issue the narrow BYOK operation entitlement only after an exact user request
-- resolves to a currently published and otherwise executable registry route.
-- This creates no route, changes no policy, and never handles key material.
set local role noitra_rpc_owner;

create function private.issue_byok_credential_entitlement_v1(
  p_actor uuid,
  p_workspace_id uuid,
  p_request_id uuid,
  p_deployment_revision_id uuid,
  p_policy_revision_id uuid,
  p_validity_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_observed_at timestamptz := statement_timestamp();
  v_valid_until timestamptz;
  v_scope record;
  v_existing public.registry_credential_entitlements%rowtype;
  v_entitlement_id uuid := extensions.gen_random_uuid();
  v_evidence jsonb;
  v_evidence_digest text;
begin
  if p_actor is null or p_workspace_id is null or p_request_id is null
     or p_deployment_revision_id is null or p_policy_revision_id is null
     or p_validity_seconds is null or p_validity_seconds not between 300 and 86400 then
    raise exception 'INVALID_BYOK_ENTITLEMENT_REQUEST' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'byok-entitlement:' || p_workspace_id::text || ':' || p_request_id::text || ':'
      || p_deployment_revision_id::text || ':' || p_policy_revision_id::text, 0));

  select r.workspace_id, r.request_id, r.requester_id, r.credential_handle_id,
      r.credential_epoch, r.provider_key, r.model_id,
      h.owner_id, h.epoch as current_credential_epoch, h.state as credential_state,
      h.provider_verified_at,
      provider.id as provider_id, identity.id as model_identity_id,
      d.id as deployment_id, d.valid_until as deployment_valid_until,
      encode(extensions.digest(convert_to(d.revision_proof::text,'UTF8'),'sha256'),'hex') as revision_proof_digest,
      d.effective_time_precision, d.effective_from, d.effective_to,
      d.effective_from_date, d.effective_to_date,
      d.capability_revision_id, d.policy_revision_id as deployment_policy_id,
      d.model_id as deployment_model_id, d.surface_id,
      endpoint.config_key as endpoint_config_id,
      endpoint.config_digest,
      capability.valid_until as capability_valid_until, capability.revision_digest as capability_digest,
      tariff.id as tariff_revision_id, tariff.expires_at as tariff_valid_until,
      tariff.revision_digest as tariff_digest,
      tariff.effective_from as tariff_effective_from, tariff.effective_to as tariff_effective_to,
      tariff.effective_from_date as tariff_effective_from_date,
      tariff.effective_to_date as tariff_effective_to_date,
      health.valid_until as health_valid_until,
      health.observed_at as health_observed_at,
      health.updated_at as health_updated_at,
      snapshot.expires_at as snapshot_valid_until,
      snapshot.id as catalog_snapshot_id,
      provider_partition.id as partition_id,
      provider_partition.partition_digest,
      policy.digest as policy_digest,
      model.lifecycle as account_model_lifecycle
    into v_scope
    from private.byok_route_approval_requests r
    join public.workspaces workspace on workspace.id = r.workspace_id and workspace.state = 'active'
    join public.memberships membership on membership.workspace_id = r.workspace_id
      and membership.user_id = r.requester_id and membership.state = 'active'
      and membership.role in ('owner','admin')
    join public.credential_handles h on h.workspace_id = r.workspace_id
      and h.id = r.credential_handle_id and h.owner_id = r.requester_id
      and h.provider_id = r.provider_key
    join private.byok_credential_models model on model.workspace_id = r.workspace_id
      and model.credential_handle_id = r.credential_handle_id and model.model_id = r.model_id
      and model.lifecycle = 'active'
    join public.registry_providers provider on provider.provider_key = r.provider_key
    join public.provider_model_identities identity on identity.provider_id = provider.id
      and identity.provider_model_id = r.model_id
    join public.deployment_revisions d on d.id = p_deployment_revision_id
      and d.registry_provider_id = provider.id and d.model_identity_id = identity.id
      and d.model_id = r.model_id and d.lifecycle_state in ('verified','active')
      and d.revision_proof->>'kind' = 'versioned_identity'
      and d.valid_until > v_observed_at and d.observed_at <= v_observed_at
      and d.effective_time_precision <> 'unknown'
      and (d.effective_from is null or d.effective_from <= v_observed_at)
      and (d.effective_to is null or d.effective_to > v_observed_at)
      and (d.effective_time_precision <> 'day' or d.effective_from_date is null
        or d.effective_from_date <= (v_observed_at at time zone 'UTC')::date)
      and (d.effective_time_precision <> 'day' or d.effective_to_date is null
        or d.effective_to_date > (v_observed_at at time zone 'UTC')::date)
      and d.policy_revision_id = p_policy_revision_id
    join public.catalog_snapshots snapshot on snapshot.id = d.catalog_snapshot_id
      and snapshot.policy_revision_id = p_policy_revision_id
      and snapshot.expires_at > v_observed_at
    join public.registry_publications publication on publication.snapshot_id = snapshot.id
      and publication.source_digest = snapshot.source_digest
    join public.registry_catalog_heads catalog_head on catalog_head.catalog_key = publication.catalog_key
      and catalog_head.current_snapshot_id = snapshot.id
    join public.catalog_snapshot_partitions snapshot_partition
      on snapshot_partition.catalog_snapshot_id = snapshot.id
      and snapshot_partition.provider_id = provider.id
    join public.registry_provider_partitions provider_partition on provider_partition.id = snapshot_partition.partition_id
      and provider_partition.provider_id = provider.id and provider_partition.completeness = 'complete'
      and snapshot_partition.partition_digest = provider_partition.partition_digest
    join public.registry_partition_deployments partition_deployment
      on partition_deployment.partition_id = provider_partition.id
      and partition_deployment.deployment_revision_id = d.id
      and partition_deployment.capability_revision_id = d.capability_revision_id
      and partition_deployment.selection_state = 'eligible'
    join public.registry_endpoint_configs endpoint on endpoint.provider_id = provider.id
      and endpoint.config_key = d.endpoint_config_key and endpoint.surface_id = d.surface_id
      and endpoint.approval_state = 'approved'
      and endpoint.surface_id in ('openai_chat_completions_sse_v1','anthropic_messages_sse_v1')
    join public.registry_capability_revisions capability on capability.id = d.capability_revision_id
      and capability.deployment_revision_id = d.id and capability.policy_revision_id = p_policy_revision_id
      and capability.state = 'active' and capability.observed_at <= v_observed_at
      and capability.valid_until > v_observed_at
    join public.registry_capability_assertions context_limit on context_limit.capability_revision_id = capability.id
      and context_limit.capability_key = 'context_window_tokens' and context_limit.status = 'supported'
      and context_limit.value->>'kind' = 'integer'
      and (context_limit.value->>'value') ~ '^[1-9][0-9]{0,23}$'
      and context_limit.tested_at <= v_observed_at and context_limit.valid_until > v_observed_at
    join public.registry_capability_assertions output_limit on output_limit.capability_revision_id = capability.id
      and output_limit.capability_key = 'max_output_tokens' and output_limit.status = 'supported'
      and output_limit.value->>'kind' = 'integer'
      and (output_limit.value->>'value') ~ '^[1-9][0-9]{0,23}$'
      and output_limit.tested_at <= v_observed_at and output_limit.valid_until > v_observed_at
    join public.tariff_revisions tariff on tariff.deployment_revision_id = d.id
      and tariff.tariff_state in ('active','sunset_scheduled') and tariff.certainty in ('known','bounded')
      and tariff.region_scope = d.effective_region_scope
      and tariff.effective_time_precision <> 'unknown' and tariff.expires_at > v_observed_at
      and (tariff.effective_from is null or tariff.effective_from <= v_observed_at)
      and (tariff.effective_to is null or tariff.effective_to > v_observed_at)
      and (tariff.effective_time_precision <> 'day' or tariff.effective_from_date is null
        or tariff.effective_from_date <= (v_observed_at at time zone 'UTC')::date)
      and (tariff.effective_time_precision <> 'day' or tariff.effective_to_date is null
        or tariff.effective_to_date > (v_observed_at at time zone 'UTC')::date)
    join public.registry_tariff_charge_rule_sets charge_rules on charge_rules.tariff_revision_id = tariff.id
      and charge_rules.digest = tariff.charge_rules_digest
    join public.policy_revisions policy on policy.id = p_policy_revision_id
      and policy.state = 'approved'
    join public.route_controls control on control.deployment_revision_id = d.id and control.enabled
    join public.registry_route_health health on health.deployment_revision_id = d.id
      and health.state = 'healthy' and health.observed_at <= v_observed_at
      and health.valid_until > v_observed_at
   where r.workspace_id = p_workspace_id and r.request_id = p_request_id
     and r.requester_id = p_actor and r.credential_epoch = h.epoch
     and h.state = 'active' and h.provider_verified_at is not null
     and r.credential_epoch > 0;

  if not found then
    raise exception 'BYOK_ENTITLEMENT_ROUTE_NOT_READY' using errcode = 'P0001';
  end if;

  if v_scope.deployment_policy_id is distinct from p_policy_revision_id
     or v_scope.current_credential_epoch <> v_scope.credential_epoch
     or v_scope.account_model_lifecycle is distinct from 'active' then
    raise exception 'BYOK_ENTITLEMENT_SCOPE_CHANGED' using errcode = 'P0001';
  end if;

  v_valid_until := least(
    v_observed_at + p_validity_seconds * interval '1 second',
    v_scope.deployment_valid_until,
    v_scope.capability_valid_until,
    v_scope.tariff_valid_until,
    v_scope.health_valid_until,
    v_scope.snapshot_valid_until
  );
  if v_scope.effective_to is not null then v_valid_until := least(v_valid_until, v_scope.effective_to); end if;
  if v_scope.effective_to_date is not null then
    v_valid_until := least(v_valid_until, (v_scope.effective_to_date::timestamp at time zone 'UTC'));
  end if;
  if v_scope.tariff_effective_to is not null then v_valid_until := least(v_valid_until, v_scope.tariff_effective_to); end if;
  if v_scope.tariff_effective_to_date is not null then
    v_valid_until := least(v_valid_until, (v_scope.tariff_effective_to_date::timestamp at time zone 'UTC'));
  end if;
  if v_valid_until <= v_observed_at then
    raise exception 'BYOK_ENTITLEMENT_EVIDENCE_EXPIRED' using errcode = 'P0001';
  end if;

  v_evidence := jsonb_build_object(
    'schemaVersion',1,'requestId',p_request_id,'workspaceId',v_scope.workspace_id,
    'ownerId',v_scope.requester_id,'credentialHandleId',v_scope.credential_handle_id,
    'credentialEpoch',v_scope.credential_epoch::text,'providerKey',v_scope.provider_key,
    'modelId',v_scope.model_id,'modelIdentityId',v_scope.model_identity_id,
    'deploymentRevisionId',v_scope.deployment_id,'revisionProofDigest',v_scope.revision_proof_digest,
    'endpointConfigId',v_scope.endpoint_config_id,'configDigest',v_scope.config_digest,
    'capabilityRevisionId',v_scope.capability_revision_id,'capabilityDigest',v_scope.capability_digest,
    'tariffRevisionId',v_scope.tariff_revision_id,'tariffDigest',v_scope.tariff_digest,
    'catalogSnapshotId',v_scope.catalog_snapshot_id,'partitionId',v_scope.partition_id,
    'partitionDigest',v_scope.partition_digest,'routeHealthObservedAtUtc',v_scope.health_observed_at,
    'routeHealthUpdatedAtUtc',v_scope.health_updated_at,
    'policyRevisionId',p_policy_revision_id,'policyDigest',v_scope.policy_digest,
    'operation','model.generate','validitySeconds',p_validity_seconds
  );
  v_evidence_digest := encode(extensions.digest(convert_to(v_evidence::text,'UTF8'),'sha256'),'hex');

  select * into v_existing from public.registry_credential_entitlements entitlement
   where entitlement.workspace_id = v_scope.workspace_id
     and entitlement.owner_id = v_scope.requester_id
     and entitlement.credential_handle_id = v_scope.credential_handle_id
     and entitlement.credential_epoch = v_scope.credential_epoch
     and entitlement.deployment_revision_id = v_scope.deployment_id
     and entitlement.operation = 'model.generate'
     and entitlement.policy_revision_id = p_policy_revision_id
     and entitlement.result = 'verified'
     and entitlement.valid_until > v_observed_at
     and entitlement.valid_until <= v_valid_until
     and entitlement.evidence_digest = v_evidence_digest
   order by entitlement.observed_at desc, entitlement.created_at desc, entitlement.id desc
   limit 1;
  if found then
    return jsonb_build_object('schemaVersion',1,'requestId',p_request_id,
      'workspaceId',v_existing.workspace_id,'entitlementId',v_existing.id,
      'evidenceDigest',v_existing.evidence_digest,'observedAtUtc',v_existing.observed_at,
      'validUntilUtc',v_existing.valid_until,'replayed',true);
  end if;

  insert into public.registry_credential_entitlements(
    id,workspace_id,owner_id,credential_handle_id,credential_epoch,deployment_revision_id,
    operation,policy_revision_id,result,observed_at,valid_until,evidence_digest
  ) values (
    v_entitlement_id,v_scope.workspace_id,v_scope.requester_id,v_scope.credential_handle_id,
    v_scope.credential_epoch,v_scope.deployment_id,'model.generate',p_policy_revision_id,
    'verified',v_observed_at,v_valid_until,v_evidence_digest
  );

  return jsonb_build_object('schemaVersion',1,'requestId',p_request_id,
    'workspaceId',v_scope.workspace_id,'entitlementId',v_entitlement_id,
    'evidenceDigest',v_evidence_digest,'observedAtUtc',v_observed_at,
    'validUntilUtc',v_valid_until,'replayed',false);
end
$$;

alter function private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)
  owner to noitra_rpc_owner;
revoke all on function private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)
  to noitra_registry_operator, postgres;
grant select on public.registry_providers, public.provider_model_identities,
  public.deployment_revisions, public.catalog_snapshots, public.catalog_snapshot_partitions,
  public.registry_publications, public.registry_catalog_heads,
  public.registry_provider_partitions, public.registry_partition_deployments,
  public.registry_endpoint_configs, public.registry_capability_revisions,
  public.registry_capability_assertions, public.tariff_revisions,
  public.registry_tariff_charge_rule_sets, public.policy_revisions,
  public.route_controls, public.registry_route_health to noitra_rpc_owner;
grant select on private.byok_route_approval_requests, private.byok_credential_models to noitra_rpc_owner;
grant insert on public.registry_credential_entitlements to noitra_rpc_owner;

reset role;
commit;
