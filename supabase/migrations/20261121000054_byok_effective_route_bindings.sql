-- Immutable, workspace-scoped BYOK effective route records. A binding stores
-- provider route metadata and opaque credential identity only; it never stores
-- credential material or secret-store references.

create table public.registry_effective_route_bindings (
  workspace_id uuid not null,
  binding_id uuid not null,
  owner_id uuid not null,
  deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
  endpoint_config_id text not null,
  upstream_route_id text,
  revision_proof_digest text not null check (revision_proof_digest ~ '^[0-9a-f]{64}$'),
  effective_region_scope text not null,
  payer_ref text not null,
  tariff_revision_id uuid not null,
  credential_handle_id uuid not null,
  credential_epoch bigint not null check (credential_epoch > 0),
  credential_entitlement_id uuid not null,
  entitlement_evidence_digest text not null check (entitlement_evidence_digest ~ '^[0-9a-f]{64}$'),
  config_digest text not null check (config_digest ~ '^[0-9a-f]{64}$'),
  policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
  data_policy_digest text not null check (data_policy_digest ~ '^[0-9a-f]{64}$'),
  operation text not null check (operation ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  binding_digest text not null check (binding_digest ~ '^[0-9a-f]{64}$'),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 16384),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, binding_id),
  unique (workspace_id, owner_id, deployment_revision_id, credential_handle_id,
    credential_epoch, operation, policy_revision_id, binding_id),
  foreign key (workspace_id, owner_id) references public.memberships(workspace_id, user_id) on delete restrict,
  foreign key (workspace_id, credential_handle_id) references public.credential_handles(workspace_id, id) on delete restrict,
  foreign key (workspace_id, owner_id, credential_handle_id, credential_epoch,
    deployment_revision_id, operation, policy_revision_id, credential_entitlement_id)
    references public.registry_credential_entitlements(workspace_id, owner_id, credential_handle_id,
      credential_epoch, deployment_revision_id, operation, policy_revision_id, id) on delete restrict,
  foreign key (deployment_revision_id, tariff_revision_id)
    references public.tariff_revisions(deployment_revision_id, id) on delete restrict,
  check (endpoint_config_id ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  check (upstream_route_id is null or upstream_route_id ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  check (effective_region_scope ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  check (payer_ref = 'byok:' || credential_handle_id::text),
  check (convert_from(canonical_body, 'UTF8')::jsonb = jsonb_build_object(
    'schemaVersion', 1, 'id', binding_id, 'workspaceId', workspace_id, 'ownerId', owner_id,
    'deploymentRevisionId', deployment_revision_id, 'endpointConfigId', endpoint_config_id,
    'upstreamRouteId', upstream_route_id, 'revisionProofDigest', revision_proof_digest,
    'effectiveRegionScope', effective_region_scope, 'payerRef', payer_ref,
    'tariffRevisionId', tariff_revision_id, 'credentialHandleId', credential_handle_id,
    'credentialEpoch', credential_epoch::text, 'credentialEntitlementId', credential_entitlement_id,
    'entitlementEvidenceDigest', entitlement_evidence_digest, 'configDigest', config_digest,
    'policyRevisionId', policy_revision_id, 'dataPolicyDigest', data_policy_digest,
    'operation', operation)),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = binding_digest)
);

create index registry_effective_route_bindings_lookup
  on public.registry_effective_route_bindings
  (workspace_id, owner_id, deployment_revision_id, credential_handle_id, credential_epoch, operation, created_at desc);
create trigger registry_effective_route_bindings_append_only
  before update or delete on public.registry_effective_route_bindings
  for each row execute function private.reject_append_only_change();
alter table public.registry_effective_route_bindings enable row level security;
revoke all on public.registry_effective_route_bindings from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;

create function private.publish_byok_effective_route_binding(
  p_actor uuid, p_body jsonb, p_canonical_body bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_checked_at timestamptz := statement_timestamp();
  v_workspace uuid;
  v_binding uuid;
  v_owner uuid;
  v_deployment uuid;
  v_endpoint text;
  v_upstream text;
  v_revision_proof_digest text;
  v_region text;
  v_payer text;
  v_tariff uuid;
  v_handle uuid;
  v_credential_epoch bigint;
  v_entitlement uuid;
  v_entitlement_digest text;
  v_config_digest text;
  v_policy uuid;
  v_data_policy_digest text;
  v_operation text;
  v_binding_digest text;
  v_existing public.registry_effective_route_bindings%rowtype;
begin
  if p_actor is null or p_body is null or jsonb_typeof(p_body) is distinct from 'object'
     or (case when jsonb_typeof(p_body) = 'object' then p_body - array[
       'schemaVersion','workspaceId','id','ownerId','deploymentRevisionId','endpointConfigId',
       'upstreamRouteId','revisionProofDigest','effectiveRegionScope','payerRef','tariffRevisionId',
       'credentialHandleId','credentialEpoch','credentialEntitlementId','entitlementEvidenceDigest',
       'configDigest','policyRevisionId','dataPolicyDigest','operation'
     ]::text[] <> '{}'::jsonb
     or not (p_body ?& array[
       'schemaVersion','workspaceId','id','ownerId','deploymentRevisionId','endpointConfigId',
       'upstreamRouteId','revisionProofDigest','effectiveRegionScope','payerRef','tariffRevisionId',
       'credentialHandleId','credentialEpoch','credentialEntitlementId','entitlementEvidenceDigest',
       'configDigest','policyRevisionId','dataPolicyDigest','operation'
     ]) else true end)
     or p_body->>'schemaVersion' is distinct from '1'
     or p_canonical_body is null or octet_length(p_canonical_body) not between 1 and 16384
     or convert_from(p_canonical_body, 'UTF8')::jsonb is distinct from p_body then
    raise exception 'INVALID_BYOK_ROUTE_BINDING' using errcode = 'P0001';
  end if;
  v_workspace := (p_body->>'workspaceId')::uuid;
  v_binding := (p_body->>'id')::uuid;
  v_owner := (p_body->>'ownerId')::uuid;
  v_deployment := (p_body->>'deploymentRevisionId')::uuid;
  v_endpoint := p_body->>'endpointConfigId';
  v_upstream := p_body->>'upstreamRouteId';
  v_revision_proof_digest := p_body->>'revisionProofDigest';
  v_region := p_body->>'effectiveRegionScope';
  v_payer := p_body->>'payerRef';
  v_tariff := (p_body->>'tariffRevisionId')::uuid;
  v_handle := (p_body->>'credentialHandleId')::uuid;
  if coalesce(p_body->>'credentialEpoch','') !~ '^[1-9][0-9]{0,18}$' then
    raise exception 'INVALID_BYOK_ROUTE_BINDING' using errcode = 'P0001';
  end if;
  if (p_body->>'credentialEpoch')::numeric > 9223372036854775807 then
    raise exception 'INVALID_BYOK_ROUTE_BINDING' using errcode = 'P0001';
  end if;
  v_credential_epoch := (p_body->>'credentialEpoch')::bigint;
  v_entitlement := (p_body->>'credentialEntitlementId')::uuid;
  v_entitlement_digest := p_body->>'entitlementEvidenceDigest';
  v_config_digest := p_body->>'configDigest';
  v_policy := (p_body->>'policyRevisionId')::uuid;
  v_data_policy_digest := p_body->>'dataPolicyDigest';
  v_operation := p_body->>'operation';
  if v_workspace is null or v_binding is null or v_owner is null or v_deployment is null
     or v_tariff is null or v_handle is null or v_policy is null or v_entitlement is null or v_credential_epoch <= 0
     or v_endpoint is null or v_revision_proof_digest !~ '^[0-9a-f]{64}$'
     or v_region is null or v_payer is distinct from 'byok:' || v_handle::text
     or v_entitlement_digest !~ '^[0-9a-f]{64}$'
     or v_config_digest !~ '^[0-9a-f]{64}$' or v_data_policy_digest !~ '^[0-9a-f]{64}$'
     or v_operation is null or v_operation !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' then
    raise exception 'INVALID_BYOK_ROUTE_BINDING' using errcode = 'P0001';
  end if;
  v_binding_digest := encode(extensions.digest(p_canonical_body, 'sha256'), 'hex');

  if not exists (select 1 from public.workspaces w join public.memberships m
      on m.workspace_id = w.id and m.user_id = p_actor
    where w.id = v_workspace and w.state = 'active' and m.state = 'active'
      and m.role in ('owner','admin') and v_owner = p_actor)
     or not exists (select 1 from public.credential_handles h
       join public.registry_providers provider on provider.provider_key = h.provider_id
       join public.deployment_revisions d on d.registry_provider_id = provider.id
       join public.registry_endpoint_configs endpoint on endpoint.provider_id = provider.id
         and endpoint.config_key = d.endpoint_config_key and endpoint.approval_state = 'approved'
       join public.route_controls control on control.deployment_revision_id = d.id and control.enabled
       join public.tariff_revisions tariff on tariff.deployment_revision_id = d.id
         and tariff.id = v_tariff and tariff.tariff_state in ('active','sunset_scheduled')
         and tariff.region_scope = d.effective_region_scope
         and tariff.expires_at > v_checked_at
         and tariff.effective_time_precision <> 'unknown'
         and (tariff.effective_from is null or tariff.effective_from <= v_checked_at)
         and (tariff.effective_to is null or tariff.effective_to > v_checked_at)
         and (tariff.effective_time_precision <> 'day' or tariff.effective_from_date is null
           or tariff.effective_from_date <= (v_checked_at at time zone 'UTC')::date)
         and (tariff.effective_time_precision <> 'day' or tariff.effective_to_date is null
           or tariff.effective_to_date > (v_checked_at at time zone 'UTC')::date)
       join public.registry_route_health health on health.deployment_revision_id = d.id
         and health.state = 'healthy' and health.valid_until > v_checked_at
       join public.registry_capability_revisions capability on capability.id = d.capability_revision_id
         and capability.deployment_revision_id = d.id and capability.state = 'active'
         and capability.policy_revision_id = d.policy_revision_id
         and capability.observed_at <= v_checked_at and capability.valid_until > v_checked_at
       join public.policy_revisions policy on policy.id = d.policy_revision_id and policy.state = 'approved'
       where h.workspace_id = v_workspace and h.id = v_handle and h.owner_id = v_owner
         and h.epoch = v_credential_epoch and h.state = 'active'
         and d.id = v_deployment and d.lifecycle_state in ('verified','active')
         and d.valid_until > v_checked_at
         and d.effective_time_precision <> 'unknown'
         and (d.effective_time_precision <> 'day' or d.effective_from_date is null
           or d.effective_from_date <= (v_checked_at at time zone 'UTC')::date)
         and (d.effective_time_precision <> 'day' or d.effective_to_date is null
           or d.effective_to_date > (v_checked_at at time zone 'UTC')::date)
         and d.policy_revision_id = v_policy and d.endpoint_config_key = v_endpoint
         and d.upstream_route_id is not distinct from v_upstream
         and d.effective_region_scope = v_region and endpoint.config_digest = v_config_digest
         and policy.digest = v_data_policy_digest
         and encode(extensions.digest(convert_to(d.revision_proof::text, 'UTF8'), 'sha256'), 'hex') = v_revision_proof_digest
         and exists (select 1 from public.registry_credential_entitlements entitlement
           where entitlement.id = v_entitlement and entitlement.evidence_digest = v_entitlement_digest
             and entitlement.workspace_id = v_workspace and entitlement.owner_id = v_owner
             and entitlement.credential_handle_id = v_handle and entitlement.credential_epoch = v_credential_epoch
             and entitlement.deployment_revision_id = v_deployment and entitlement.operation = v_operation
             and entitlement.policy_revision_id = v_policy and entitlement.result = 'verified'
             and entitlement.observed_at <= v_checked_at and entitlement.valid_until > v_checked_at
             and not exists (select 1 from public.registry_credential_entitlements newer
               where newer.workspace_id = entitlement.workspace_id and newer.owner_id = entitlement.owner_id
                 and newer.credential_handle_id = entitlement.credential_handle_id
                 and newer.credential_epoch = entitlement.credential_epoch
                 and newer.deployment_revision_id = entitlement.deployment_revision_id
                 and newer.operation = entitlement.operation and newer.policy_revision_id = entitlement.policy_revision_id
                 and newer.observed_at <= v_checked_at
                 and (newer.observed_at, newer.created_at, newer.id) > (entitlement.observed_at, entitlement.created_at, entitlement.id)))) then
    raise exception 'BYOK_ROUTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_existing from public.registry_effective_route_bindings b
   where b.workspace_id = v_workspace and b.binding_id = v_binding;
  if found then
    if v_existing.binding_digest = v_binding_digest and v_existing.canonical_body = p_canonical_body then
      return jsonb_build_object('schemaVersion',1,'bindingId',v_binding,'bindingDigest',v_binding_digest,'replayed',true);
    end if;
    raise exception 'BYOK_ROUTE_BINDING_CONFLICT' using errcode = 'P0001';
  end if;

  insert into public.registry_effective_route_bindings(
    workspace_id,binding_id,owner_id,deployment_revision_id,endpoint_config_id,upstream_route_id,
    revision_proof_digest,effective_region_scope,payer_ref,tariff_revision_id,credential_handle_id,
    credential_epoch,credential_entitlement_id,entitlement_evidence_digest,config_digest,
    policy_revision_id,data_policy_digest,operation,binding_digest,canonical_body
  ) values (
    v_workspace,v_binding,v_owner,v_deployment,v_endpoint,v_upstream,v_revision_proof_digest,
    v_region,v_payer,v_tariff,v_handle,v_credential_epoch,v_entitlement,v_entitlement_digest,v_config_digest,v_policy,
    v_data_policy_digest,v_operation,v_binding_digest,p_canonical_body
  );
  return jsonb_build_object('schemaVersion',1,'bindingId',v_binding,'bindingDigest',v_binding_digest,'replayed',false);
end
$$;

-- Return one current, secret-free BYOK source for a single persisted binding.
-- Quote assembly must still merge this with the exact approved route profile and
-- pin both results at quote creation; this reader alone does not authorize send.
create function private.read_byok_route_authority_source(
  p_actor uuid, p_workspace_id uuid, p_binding_id uuid, p_operation text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_captured_at timestamptz := statement_timestamp();
  v_source jsonb;
begin
  if p_actor is null or p_workspace_id is null or p_binding_id is null
     or p_operation is null or p_operation !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' then
    raise exception 'INVALID_BYOK_ROUTE_AUTHORITY_REQUEST' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', b.workspace_id,
    'ownerId', b.owner_id,
    'bindingId', b.binding_id,
    'capturedAtUtc', v_captured_at,
    'operation', b.operation,
    'providerId', d.registry_provider_id,
    'modelIdentityId', d.model_identity_id,
    'requestedModelId', model_identity.provider_model_id,
    'credentialHandle', jsonb_build_object(
      'id', h.id, 'providerKey', provider.provider_key, 'epoch', h.epoch::text,
      'state', h.state, 'capturedAtUtc', v_captured_at),
    'routeBinding', jsonb_build_object(
      'deploymentRevisionId', b.deployment_revision_id,
      'endpointConfigId', b.endpoint_config_id,
      'upstreamRouteId', b.upstream_route_id,
      'revisionProofDigest', b.revision_proof_digest,
      'effectiveRegionScope', b.effective_region_scope,
      'payerRef', b.payer_ref,
      'tariffRevisionId', b.tariff_revision_id,
      'credentialHandleId', b.credential_handle_id,
      'credentialEpoch', b.credential_epoch::text,
      'policyRevisionId', b.policy_revision_id,
      'dataPolicyDigest', b.data_policy_digest,
      'configDigest', b.config_digest),
    'entitlement', jsonb_build_object(
      'id', entitlement.id, 'workspaceId', entitlement.workspace_id,
      'ownerId', entitlement.owner_id, 'credentialHandleId', entitlement.credential_handle_id,
      'credentialEpoch', entitlement.credential_epoch::text,
      'deploymentRevisionId', entitlement.deployment_revision_id,
      'operation', entitlement.operation, 'policyRevisionId', entitlement.policy_revision_id,
      'result', entitlement.result, 'observedAtUtc', entitlement.observed_at,
      'validUntilUtc', entitlement.valid_until, 'evidenceDigest', entitlement.evidence_digest))
    into v_source
    from public.registry_effective_route_bindings b
    join public.credential_handles h on h.workspace_id = b.workspace_id
      and h.id = b.credential_handle_id and h.owner_id = b.owner_id
      and h.epoch = b.credential_epoch and h.state = 'active'
    join public.deployment_revisions d on d.id = b.deployment_revision_id
      and d.registry_provider_id is not null and d.lifecycle_state in ('verified','active')
      and d.valid_until > v_captured_at and d.policy_revision_id = b.policy_revision_id
      and d.endpoint_config_key = b.endpoint_config_id
      and d.upstream_route_id is not distinct from b.upstream_route_id
      and d.effective_region_scope = b.effective_region_scope
      and encode(extensions.digest(convert_to(d.revision_proof::text, 'UTF8'), 'sha256'), 'hex') = b.revision_proof_digest
    join public.registry_providers provider on provider.id = d.registry_provider_id
      and provider.provider_key = h.provider_id
    join public.provider_model_identities model_identity on model_identity.provider_id = d.registry_provider_id
      and model_identity.id = d.model_identity_id and model_identity.provider_model_id = d.model_id
    join public.registry_endpoint_configs endpoint on endpoint.provider_id = d.registry_provider_id
      and endpoint.config_key = b.endpoint_config_id and endpoint.approval_state = 'approved'
      and endpoint.config_digest = b.config_digest
    join public.route_controls control on control.deployment_revision_id = d.id and control.enabled
    join public.registry_route_health health on health.deployment_revision_id = d.id
      and health.state = 'healthy' and health.valid_until > v_captured_at
    join public.registry_capability_revisions capability on capability.id = d.capability_revision_id
      and capability.deployment_revision_id = d.id and capability.state = 'active'
      and capability.policy_revision_id = d.policy_revision_id
      and capability.observed_at <= v_captured_at and capability.valid_until > v_captured_at
    join public.tariff_revisions tariff on tariff.id = b.tariff_revision_id
      and tariff.deployment_revision_id = d.id and tariff.tariff_state in ('active','sunset_scheduled')
      and tariff.region_scope = b.effective_region_scope
      and tariff.expires_at > v_captured_at and tariff.effective_time_precision <> 'unknown'
      and (tariff.effective_from is null or tariff.effective_from <= v_captured_at)
      and (tariff.effective_to is null or tariff.effective_to > v_captured_at)
      and (tariff.effective_time_precision <> 'day' or tariff.effective_from_date is null
        or tariff.effective_from_date <= (v_captured_at at time zone 'UTC')::date)
      and (tariff.effective_time_precision <> 'day' or tariff.effective_to_date is null
        or tariff.effective_to_date > (v_captured_at at time zone 'UTC')::date)
    join public.policy_revisions policy on policy.id = b.policy_revision_id
      and policy.state = 'approved' and policy.digest = b.data_policy_digest
    join public.registry_credential_entitlements entitlement on entitlement.id = b.credential_entitlement_id
      and entitlement.evidence_digest = b.entitlement_evidence_digest
      and entitlement.workspace_id = b.workspace_id and entitlement.owner_id = b.owner_id
      and entitlement.credential_handle_id = b.credential_handle_id
      and entitlement.credential_epoch = b.credential_epoch
      and entitlement.deployment_revision_id = b.deployment_revision_id
      and entitlement.operation = b.operation and entitlement.policy_revision_id = b.policy_revision_id
      and entitlement.result = 'verified' and entitlement.observed_at <= v_captured_at
      and entitlement.valid_until > v_captured_at
      and not exists (select 1 from public.registry_credential_entitlements newer
        where newer.workspace_id = entitlement.workspace_id and newer.owner_id = entitlement.owner_id
          and newer.credential_handle_id = entitlement.credential_handle_id
          and newer.credential_epoch = entitlement.credential_epoch
          and newer.deployment_revision_id = entitlement.deployment_revision_id
          and newer.operation = entitlement.operation and newer.policy_revision_id = entitlement.policy_revision_id
          and newer.observed_at <= v_captured_at
          and (newer.observed_at, newer.created_at, newer.id) > (entitlement.observed_at, entitlement.created_at, entitlement.id))
    join public.workspaces w on w.id = b.workspace_id and w.state = 'active'
    join public.memberships m on m.workspace_id = b.workspace_id and m.user_id = p_actor
      and m.state = 'active' and m.role <> 'viewer'
    where b.workspace_id = p_workspace_id and b.binding_id = p_binding_id
      and b.owner_id = p_actor and b.operation = p_operation;

  if v_source is null then
    raise exception 'BYOK_ROUTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_source;
end
$$;

revoke all on function private.publish_byok_effective_route_binding(uuid,jsonb,bytea)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.publish_byok_effective_route_binding(uuid,jsonb,bytea)
  to noitra_registry_operator;
revoke all on function private.read_byok_route_authority_source(uuid,uuid,uuid,text)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.read_byok_route_authority_source(uuid,uuid,uuid,text)
  to noitra_web;
alter function private.publish_byok_effective_route_binding(uuid,jsonb,bytea) owner to noitra_rpc_owner;
alter function private.read_byok_route_authority_source(uuid,uuid,uuid,text) owner to noitra_rpc_owner;
grant select, insert on public.registry_effective_route_bindings to noitra_rpc_owner;
grant select on public.workspaces, public.memberships,
  public.registry_providers, public.registry_endpoint_configs, public.route_controls,
  public.registry_route_health, public.registry_credential_entitlements,
  public.registry_capability_revisions,
  public.deployment_revisions, public.tariff_revisions, public.policy_revisions
  to noitra_rpc_owner;
grant select (workspace_id, id, owner_id, provider_id, epoch, state)
  on public.credential_handles to noitra_rpc_owner;

