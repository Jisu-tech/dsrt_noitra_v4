-- Add only already implemented, strict text-only Fireworks and xAI adapters to the
-- existing model execution gates. Route publication, owner review, credentials,
-- explicit data consent, policy, tariff, entitlement, calibration, and release
-- gates are unchanged and remain mandatory.
begin;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure),'UTF8'),'sha256'),'hex') <> '19c6fb42854148fb471456b3d36858940623c1c284ecc5a4bf5cfe84db9591e3' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:issue_byok_credential_entitlement_v1' using errcode='55000';
  end if;
end $$;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure),'UTF8'),'sha256'),'hex') <> 'b9e2ca803f7239fb96df386210022aac8203e384749c2d4eecfa0a8bc8aeda94' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:issue_execution_send_permit_with_execution_fit_v2' using errcode='55000';
  end if;
end $$;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure),'UTF8'),'sha256'),'hex') <> 'd692fabed40077dcdcdfdae5e0b4b0a4880c692cbaab490772ce720662da3dbf' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:list_byok_execution_route_options' using errcode='55000';
  end if;
end $$;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure),'UTF8'),'sha256'),'hex') <> '2aeb4b6945c427f1eb1584634cda3ca17a92d28a676e7a75a4d4fe349cc88c4e' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:read_execution_token_fit_calibration_v2' using errcode='55000';
  end if;
end $$;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure),'UTF8'),'sha256'),'hex') <> '4d5de90267dbfeb8a10935fcce1349268eef3b67be2250533f22d2d578524cdc' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:read_routing_token_fit_calibration_v2' using errcode='55000';
  end if;
end $$;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure),'UTF8'),'sha256'),'hex') <> '9cba51867d12b1c22a0e6ee5077a041e78f7f5a79538d3024877a6887effb7e9' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:read_work_byok_baseline_route_source_v1' using errcode='55000';
  end if;
end $$;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)'::regprocedure),'UTF8'),'sha256'),'hex') <> 'dde921301fa4e52e24264c0fbfbb34025ead6229651aaa72236a5fcbd94bea72' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:record_execution_attempt_token_fit_v2' using errcode='55000';
  end if;
end $$;
do $$ begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef('private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)'::regprocedure),'UTF8'),'sha256'),'hex') <> '861b2cf9a081012d719e2116b58395ebe690e5784f347edfb86e2eb2cc464945' then
    raise exception 'PROVIDER_GATE_BASELINE_MISMATCH:record_execution_token_fit_calibration_sample' using errcode='55000';
  end if;
end $$;
set local role noitra_rpc_owner;
CREATE OR REPLACE FUNCTION private.issue_byok_credential_entitlement_v1(p_actor uuid, p_workspace_id uuid, p_request_id uuid, p_deployment_revision_id uuid, p_policy_revision_id uuid, p_validity_seconds integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      and endpoint.surface_id in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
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
$function$;

CREATE OR REPLACE FUNCTION private.issue_execution_send_permit_with_execution_fit_v2(p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_lease_fence bigint, p_attempt_id uuid, p_request_proof_digest text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_endpoint jsonb;
  v_legacy_proof jsonb;
  v_fit private.execution_attempt_token_fit_v2%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  v_endpoint := private.read_execution_provider_endpoint_source(p_worker,p_workspace_id,p_execution_job_id,p_lease_fence);
  select a.request_proof_body into v_legacy_proof from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.worker_id = p_worker and a.lease_fence = p_lease_fence
     and a.request_proof_digest = p_request_proof_digest and a.dispatch_state = 'prepared'
     and a.settlement_state = 'unstarted';
  select * into v_fit from private.execution_attempt_token_fit_v2 f
   where f.workspace_id = p_workspace_id and f.attempt_id = p_attempt_id
     and f.legacy_request_proof_digest = p_request_proof_digest;
  if v_legacy_proof is null or not found or v_endpoint is null then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  if v_fit.request_proof_body->>'workspaceId' is distinct from p_workspace_id::text
     or v_fit.request_proof_body->>'attemptId' is distinct from p_attempt_id::text
     or v_fit.request_proof_body->>'requestPayloadDigest' is distinct from v_legacy_proof->>'requestPayloadDigest'
     or v_fit.request_proof_body->>'routeBindingDigest' is distinct from v_legacy_proof->>'routeBindingDigest'
     or v_fit.request_proof_body->>'tokenFitEvidenceDigest' is distinct from v_fit.evidence_digest
     or v_fit.request_proof_body->>'tokenCounterProfileDigest' is distinct from v_fit.profile_digest
     or v_fit.request_proof_body->>'calibrationDigest' is distinct from v_fit.calibration_digest
     or (v_fit.evidence_body->>'validUntilUtc')::timestamptz <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = v_fit.profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or v_policy.policy_digest is distinct from v_fit.evidence_body->>'policyDigest'
     or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= clock_timestamp()
     or v_endpoint->>'workerId' is distinct from p_worker::text
     or v_endpoint->>'workspaceId' is distinct from p_workspace_id::text
     or v_endpoint->>'executionJobId' is distinct from p_execution_job_id::text
     or v_endpoint->>'leaseFence' is distinct from p_lease_fence::text
     or v_endpoint->>'nodeId' is distinct from v_fit.request_proof_body->>'nodeId'
     or v_endpoint->>'runId' is distinct from v_fit.request_proof_body->>'runId'
     or v_endpoint->>'laneId' is distinct from v_fit.request_proof_body->>'laneId'
     or v_endpoint->>'routeBindingDigest' is distinct from v_fit.request_proof_body->>'routeBindingDigest'
     or v_endpoint#>>'{registryConfig,configDigest}' is distinct from v_fit.request_proof_body->>'endpointConfigDigest'
     or v_endpoint#>>'{registryConfig,providerId}' is distinct from v_fit.request_proof_body->>'providerId'
     or v_endpoint->>'deploymentRevisionId' is distinct from v_fit.request_proof_body->>'deploymentRevisionId'
     or not ((v_fit.request_proof_body->>'adapterRevision' = 'noitra.openai.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'openai_chat_completions_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.anthropic.messages-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'anthropic_messages_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.fireworks.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'fireworks_chat_completions_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.xai.responses-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'xai_responses_sse_v1')) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  return private.issue_execution_send_permit(
    p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id,p_request_proof_digest);
end
$function$;

CREATE OR REPLACE FUNCTION private.list_byok_execution_route_options(p_actor_id uuid, p_workspace_id uuid, p_credential_handle_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text;
  v_candidate record;
  v_authority jsonb;
  v_options jsonb := '[]'::jsonb;
  v_seen integer := 0;
  v_truncated boolean := false;
begin
  if p_actor_id is null or p_workspace_id is null or p_credential_handle_id is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  select m.role into v_role
    from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id and m.state = 'active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;

  if not exists (
    select 1 from public.credential_handles h
     where h.workspace_id = p_workspace_id and h.id = p_credential_handle_id
       and h.owner_id = p_actor_id and h.state = 'active' and h.provider_verified_at is not null
  ) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  for v_candidate in
    select b.binding_id, b.operation, b.credential_epoch,
      d.id as deployment_revision_id, d.registry_provider_id,
      identity.id as model_identity_id, identity.provider_model_id as model_id,
      model.display_name, model.lifecycle, model.observed_at,
      h.provider_id as provider_key, endpoint.surface_id
    from public.registry_effective_route_bindings b
    join public.credential_handles h on h.workspace_id = b.workspace_id
      and h.id = b.credential_handle_id and h.owner_id = b.owner_id
      and h.epoch = b.credential_epoch and h.state = 'active'
    join private.byok_credential_models model on model.workspace_id = b.workspace_id
      and model.credential_handle_id = h.id
    join public.deployment_revisions d on d.id = b.deployment_revision_id
    join public.registry_providers provider on provider.id = d.registry_provider_id
      and provider.provider_key = h.provider_id
    join public.provider_model_identities identity on identity.provider_id = d.registry_provider_id
      and identity.id = d.model_identity_id and identity.provider_model_id = d.model_id
      and identity.provider_model_id = model.model_id
    join public.registry_endpoint_configs endpoint on endpoint.provider_id = d.registry_provider_id
      and endpoint.config_key = b.endpoint_config_id and endpoint.surface_id = d.surface_id
      and endpoint.approval_state = 'approved'
    join lateral (select coalesce(endpoint.endpoint_path, case endpoint.surface_id
      when 'openai_chat_completions_sse_v1' then '/v1/chat/completions'
      when 'fireworks_chat_completions_sse_v1' then '/inference/v1/chat/completions'
      when 'anthropic_messages_sse_v1' then '/v1/messages'
      when 'xai_responses_sse_v1' then '/v1/responses' end) as request_path) api_path on true
    where b.workspace_id = p_workspace_id and b.owner_id = p_actor_id
      and b.credential_handle_id = p_credential_handle_id and b.credential_epoch = h.epoch
      and b.operation = 'model.generate' and model.lifecycle = 'active'
      and endpoint.surface_id in ('openai_chat_completions_sse_v1', 'fireworks_chat_completions_sse_v1', 'anthropic_messages_sse_v1', 'xai_responses_sse_v1')
      and ((endpoint.surface_id = 'openai_chat_completions_sse_v1'
          and right(api_path.request_path, length('/chat/completions')) = '/chat/completions')
        or (endpoint.surface_id = 'fireworks_chat_completions_sse_v1'
          and right(api_path.request_path, length('/chat/completions')) = '/chat/completions')
        or (endpoint.surface_id = 'anthropic_messages_sse_v1'
          and right(api_path.request_path, length('/v1/messages')) = '/v1/messages')
        or (endpoint.surface_id = 'xai_responses_sse_v1'
          and right(api_path.request_path, length('/v1/responses')) = '/v1/responses'))
      and exists (
        select 1 from unnest(endpoint.allowed_path_prefixes) as prefix(value)
         where api_path.request_path = prefix.value
            or (right(prefix.value, 1) = '/' and left(api_path.request_path, length(prefix.value)) = prefix.value)
            or (right(prefix.value, 1) <> '/' and left(api_path.request_path, length(prefix.value) + 1) = prefix.value || '/')
      )
    order by model.model_id, b.binding_id
    limit 257
  loop
    v_seen := v_seen + 1;
    if v_seen > 256 then
      v_truncated := true;
      exit;
    end if;
    -- The shared authority reader checks the complete current deployment,
    -- endpoint, capability, health, control, tariff, policy, and entitlement
    -- chain. A stale binding is omitted; infrastructure errors still surface.
    begin
      v_authority := private.read_byok_route_authority_source(
        p_actor_id, p_workspace_id, v_candidate.binding_id, v_candidate.operation);
    exception when sqlstate 'P0001' then
      if sqlerrm = 'BYOK_ROUTE_AUTHORITY_UNAVAILABLE' then
        v_authority := null;
      else
        raise;
      end if;
    end;

    if v_authority is not null
       and v_authority->>'requestedModelId' = v_candidate.model_id
       and v_authority->>'modelIdentityId' = v_candidate.model_identity_id::text
       and v_authority->'credentialHandle'->>'id' = p_credential_handle_id::text
       and v_authority->'credentialHandle'->>'epoch' = v_candidate.credential_epoch::text
       and v_authority->'routeBinding'->>'deploymentRevisionId' = v_candidate.deployment_revision_id::text then
      v_options := v_options || jsonb_build_array(jsonb_build_object(
        'bindingId', v_candidate.binding_id,
        'credentialHandleId', p_credential_handle_id,
        'credentialEpoch', v_candidate.credential_epoch::text,
        'providerKey', v_candidate.provider_key,
        'modelId', v_candidate.model_id,
        'displayName', v_candidate.display_name,
        'modelIdentityId', v_candidate.model_identity_id,
        'deploymentRevisionId', v_candidate.deployment_revision_id,
        'operation', v_candidate.operation,
        'surfaceId', v_candidate.surface_id,
        'catalogObservedAtUtc', v_candidate.observed_at,
        'authorityCapturedAtUtc', v_authority->>'capturedAtUtc'
      ));
    end if;
  end loop;

  return jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', p_workspace_id,
    'credentialHandleId', p_credential_handle_id,
    'truncated', v_truncated,
    'routes', v_options
  );
end
$function$;

CREATE OR REPLACE FUNCTION private.read_execution_token_fit_calibration_v2(p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_lease_fence bigint, p_profile_body jsonb, p_canonical_profile_body bytea, p_profile_digest text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_profile jsonb := p_profile_body;
  v_sample_count integer;
  v_payload_bytes bigint;
  v_observations jsonb;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1
     or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(v_profile) is distinct from 'object'
     or v_profile - array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
       'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
       'modalityProfileDigest']::text[] <> '{}'::jsonb
     or v_profile ?& array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
       'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
       'modalityProfileDigest'] is not true
     or v_profile->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(v_profile->'providerId') is distinct from 'string'
     or jsonb_typeof(v_profile->'requestedModelId') is distinct from 'string'
     or jsonb_typeof(v_profile->'modelRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'apiSurface') is distinct from 'string'
     or jsonb_typeof(v_profile->'routeRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'adapterRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'serializerRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'tokenizerRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'modalityKinds') is distinct from 'array'
     or jsonb_typeof(v_profile->'modalityProfileDigest') is distinct from 'string'
     or p_canonical_profile_body is null or octet_length(p_canonical_profile_body) not between 1 and 8192
     or convert_from(p_canonical_profile_body,'UTF8')::jsonb is distinct from v_profile
     or encode(extensions.digest(p_canonical_profile_body,'sha256'),'hex') is distinct from p_profile_digest
     or v_profile->>'providerId' is null
     or v_profile->>'providerId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_profile->>'requestedModelId' is null or length(v_profile->>'requestedModelId') not between 1 and 512
     or v_profile->>'requestedModelId' !~ '^[^[:cntrl:]]+$'
     or v_profile->>'modelRevision' is null or v_profile->>'modelRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'apiSurface' is null
     or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
     or v_profile->>'routeRevision' is null or v_profile->>'routeRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'adapterRevision' is null or v_profile->>'adapterRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'tokenizerRevision' is null or v_profile->>'tokenizerRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'
     or v_profile->>'serializerRevision' is distinct from 'noitra-provider-request-json-c14n-v1'
     or v_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or v_profile->>'modalityProfileDigest' is distinct from encode(extensions.digest(
       convert_to('{"modalityKinds":["text"],"schemaVersion":1}','UTF8'),'sha256'),'hex')
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' not like 'tiktoken-1.0.22:%:model_mapped_tiktoken'))
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'fireworks_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.fireworks.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then
    raise exception 'INVALID_EXECUTION_TOKEN_FIT_SOURCE_REQUEST' using errcode = 'P0001';
  end if;
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id for share;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id;
  if not found or v_node.execution_kind <> 'model' then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_ROUTE_UNAVAILABLE' using errcode = '23514';
  end if;
  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if v_profile->>'routeRevision' is distinct from v_node.route_revision
     or v_profile->>'adapterRevision' is distinct from v_node.bound_node->>'adapterRevision'
     or v_profile->>'modelRevision' is distinct from v_node.deployment_revision_id::text then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_PROFILE_MISMATCH' using errcode = '23514';
  end if;

  with ranked as (
    select s.observation_id,s.observation_body,s.observation_canonical_body,s.observation_digest,
      s.created_at,
      row_number() over (order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc) as sample_rank,
      sum(octet_length(s.observation_canonical_body)) over (
        order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc
      ) as cumulative_bytes
    from private.execution_token_fit_calibration_samples s
    where s.workspace_id = p_workspace_id and s.profile_digest = p_profile_digest
      and s.created_at >= v_now - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz > v_now
        - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz <= v_now
  ), bounded as (
    select * from ranked where sample_rank <= 20000 and cumulative_bytes <= 5242880
  )
  select count(*)::integer,coalesce(sum(octet_length(observation_canonical_body)),0)::bigint,
    coalesce(jsonb_agg(jsonb_build_object('observationId',observation_id,'observationBody',observation_body,
      'observationDigest',observation_digest)
      order by (observation_body->>'observedAtUtc')::timestamptz desc,observation_id desc),'[]'::jsonb)
    into v_sample_count,v_payload_bytes,v_observations from bounded;
  if v_sample_count > 20000 or v_payload_bytes > 5242880 then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  v_result := jsonb_build_object(
    'schemaVersion',1,
    'workerId',p_worker,
    'workspaceId',p_workspace_id,
    'executionJobId',p_execution_job_id,
    'leaseFence',p_lease_fence::text,
    'profileBody',v_profile,
    'profileDigest',p_profile_digest,
    'policyBody',v_policy.policy_body,
    'policyDigest',v_policy.policy_digest,
    'policyCanonicalBodyDigest',v_policy.canonical_body_digest,
    'sampleCount',v_sample_count,
    'observations',v_observations
  );
  if octet_length(convert_to(v_result::text,'UTF8')) > 5242880 then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  return v_result;
end
$function$;

CREATE OR REPLACE FUNCTION private.read_routing_token_fit_calibration_v2(p_worker uuid, p_workspace_id uuid, p_routing_job_id uuid, p_lease_fence bigint, p_profile_body jsonb, p_canonical_profile_body bytea, p_profile_digest text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.routing_jobs%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_profile jsonb := p_profile_body;
  v_sample_count integer;
  v_payload_bytes bigint;
  v_observations jsonb;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null or p_lease_fence is null or p_lease_fence < 1
     or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(v_profile) is distinct from 'object'
     or v_profile - array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
       'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
       'modalityProfileDigest']::text[] <> '{}'::jsonb
     or v_profile ?& array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
       'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
       'modalityProfileDigest'] is not true
     or v_profile->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(v_profile->'providerId') is distinct from 'string'
     or jsonb_typeof(v_profile->'requestedModelId') is distinct from 'string'
     or jsonb_typeof(v_profile->'modelRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'apiSurface') is distinct from 'string'
     or jsonb_typeof(v_profile->'routeRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'adapterRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'serializerRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'tokenizerRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'modalityKinds') is distinct from 'array'
     or jsonb_typeof(v_profile->'modalityProfileDigest') is distinct from 'string'
     or p_canonical_profile_body is null or octet_length(p_canonical_profile_body) not between 1 and 8192
     or convert_from(p_canonical_profile_body,'UTF8')::jsonb is distinct from v_profile
     or encode(extensions.digest(p_canonical_profile_body,'sha256'),'hex') is distinct from p_profile_digest
     or v_profile->>'providerId' is null
     or v_profile->>'providerId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_profile->>'requestedModelId' is null or length(v_profile->>'requestedModelId') not between 1 and 512
     or v_profile->>'requestedModelId' !~ '^[^[:cntrl:]]+$'
     or v_profile->>'modelRevision' is null or v_profile->>'modelRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'apiSurface' is null
     or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
     or v_profile->>'routeRevision' is null or v_profile->>'routeRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'adapterRevision' is null or v_profile->>'adapterRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'tokenizerRevision' is null or v_profile->>'tokenizerRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'
     or v_profile->>'serializerRevision' is distinct from 'noitra-provider-request-json-c14n-v1'
     or v_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or v_profile->>'modalityProfileDigest' is distinct from encode(extensions.digest(
       convert_to('{"modalityKinds":["text"],"schemaVersion":1}','UTF8'),'sha256'),'hex')
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' not like 'tiktoken-1.0.22:%:model_mapped_tiktoken'))
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'fireworks_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.fireworks.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then
    raise exception 'INVALID_ROUTING_TOKEN_FIT_SOURCE_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now then
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'routing') then
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= v_now then
    raise exception 'ROUTING_TOKEN_FIT_POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  with ranked as (
    select s.observation_id,s.observation_body,s.observation_canonical_body,s.observation_digest,
      row_number() over (order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc) as sample_rank,
      sum(octet_length(s.observation_canonical_body)) over (
        order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc
      ) as cumulative_bytes
    from private.execution_token_fit_calibration_samples s
    where s.workspace_id = p_workspace_id and s.profile_digest = p_profile_digest
      and s.created_at >= v_now - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz > v_now
        - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz <= v_now
  ), bounded as (
    select * from ranked where sample_rank <= 20000 and cumulative_bytes <= 5242880
  )
  select count(*)::integer,coalesce(sum(octet_length(observation_canonical_body)),0)::bigint,
    coalesce(jsonb_agg(jsonb_build_object('observationId',observation_id,'observationBody',observation_body,
      'observationDigest',observation_digest)
      order by (observation_body->>'observedAtUtc')::timestamptz desc,observation_id desc),'[]'::jsonb)
    into v_sample_count,v_payload_bytes,v_observations from bounded;
  if v_sample_count > 20000 or v_payload_bytes > 5242880 then
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  v_result := jsonb_build_object(
    'schemaVersion',1,'workerId',p_worker,'workspaceId',p_workspace_id,
    'routingJobId',p_routing_job_id,'leaseFence',p_lease_fence::text,
    'profileBody',v_profile,'profileDigest',p_profile_digest,
    'policyBody',v_policy.policy_body,'policyDigest',v_policy.policy_digest,
    'policyCanonicalBodyDigest',v_policy.canonical_body_digest,
    'sampleCount',v_sample_count,'observations',v_observations);
  if octet_length(convert_to(v_result::text,'UTF8')) > 5242880 then
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  return v_result;
end
$function$;

CREATE OR REPLACE FUNCTION private.read_work_byok_baseline_route_source_v1(p_worker uuid, p_workspace_id uuid, p_routing_job_id uuid, p_lease_fence bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.routing_jobs%rowtype;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_quote public.quotes%rowtype;
  v_input public.input_snapshots%rowtype;
  v_authority jsonb;
  v_current_authority jsonb;
  v_permissions jsonb;
  v_holds jsonb;
  v_runtime jsonb;
  v_result jsonb;
  v_selection jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 then
    raise exception 'INVALID_WORK_BYOK_BASELINE_SOURCE_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now
     or v_job.plan_outbox_id is not null or v_job.plan_decision_id is not null then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select r.* into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = v_job.run_id
     and r.kind in ('work','war_soul') and r.status in ('queued','running')
     and r.manifest->>'profile' = 'live'
     and r.manifest->>'billingMode' = 'provider_direct_byok'
     and ((r.kind='work' and r.manifest#>>'{routeSelection,kind}'='byok_model')
       or (r.kind='war_soul' and r.manifest#>>'{routeSelection,kind}'='byok_model'))
   for share;
  if not found then raise exception 'WORK_BYOK_BASELINE_RUN_UNAVAILABLE' using errcode = 'P0001'; end if;

  select l.* into v_lane from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id
     and l.id = v_job.lane_id and l.kind = 'raw' and l.status in ('queued','running')
   for share;
  if not found then raise exception 'WORK_BYOK_BASELINE_LANE_UNAVAILABLE' using errcode = 'P0001'; end if;

  if not exists (
    select 1 from public.jobs q where q.workspace_id = p_workspace_id
      and q.run_id = v_job.run_id and q.lane_id = v_job.lane_id
      and q.kind = 'raw' and q.state = 'ready' and q.gate_state = 'routing'
  ) or not exists (
    select 1 from public.workspaces w join public.memberships m
      on m.workspace_id = w.id and m.user_id = v_run.user_id
     where w.id = p_workspace_id and w.state = 'active' and m.state = 'active'
       and m.role in ('owner','admin','member')
  ) or not exists (
    select 1 from public.assessment_preflight_results p
     where p.workspace_id = p_workspace_id and p.run_id = v_run.id
       and p.is_winner and p.disposition = 'allowed'
  ) then
    raise exception 'WORK_BYOK_BASELINE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select q.* into v_quote from public.quotes q
   where q.workspace_id = p_workspace_id and q.id = v_run.quote_id
     and q.user_id = v_run.user_id and q.consumed_run_id = v_run.id
   for share;
  v_selection := v_quote.proposal#>'{mode,routeSelection}';
  if not found or (v_run.kind='work' and v_quote.pins#>>'{routeAdmissionPins,workRouteSelection,kind}' is distinct from 'byok_model')
     or (v_run.kind='war_soul' and (v_quote.pins#>>'{routeAdmissionPins,mode}' is distinct from 'war_soul'
       or v_quote.pins#>>'{routeAdmissionPins,baseline,credentialHandleId}' is distinct from v_selection->>'credentialHandleId'
       or v_quote.pins#>>'{routeAdmissionPins,baseline,credentialEpoch}' is distinct from v_selection->>'credentialEpoch'))
     or v_quote.pins->'routeAdmissionPins' is distinct from v_run.manifest->'routeAdmissionPins'
     or v_quote.pins->'routeAuthoritySource' is distinct from v_run.manifest->'routeAuthoritySource'
     or v_quote.proposal#>'{mode,routeSelection}' is distinct from v_run.manifest->'routeSelection'
     or jsonb_typeof(v_quote.proposal#>'{input,attachmentIds}') is distinct from 'array'
     or jsonb_array_length(v_quote.proposal#>'{input,attachmentIds}') <> 0 then
    raise exception 'WORK_BYOK_BASELINE_QUOTE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select i.* into v_input from public.input_snapshots i
   where i.workspace_id = p_workspace_id and i.id = v_run.input_id
     and i.schema_version = 1 and i.digest = v_run.manifest->>'inputDigest'
   for share;
  if not found or v_input.payload->>'schemaVersion' is distinct from '1'
     or v_input.payload#>>'{taskTextSource,kind}' is distinct from 'prompt'
     or jsonb_typeof(v_input.payload->'attachments') is distinct from 'array'
     or jsonb_array_length(v_input.payload->'attachments') <> 0
     or exists (select 1 from private.run_input_refs x
       where x.workspace_id = p_workspace_id and x.run_id = v_run.id)
     or length(btrim(coalesce(v_input.payload->>'originalText',''))) = 0
     or octet_length(v_input.payload->>'originalText') > 16384 then
    raise exception 'WORK_BYOK_BASELINE_TEXT_SNAPSHOT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select private.read_routing_quote_authority(p_worker,p_workspace_id,p_routing_job_id,p_lease_fence)
    into v_authority;
  if v_run.kind='war_soul' then
    select private.read_war_soul_byok_quote_authority(v_run.user_id,p_workspace_id,
      v_quote.pins#>>'{routeAuthoritySource,routeProfile,policyRevision}',v_selection)
      into v_current_authority;
  else
    select private.read_work_byok_quote_authority(v_run.user_id,p_workspace_id,
      v_quote.pins#>>'{routeAuthoritySource,routeProfile,policyRevision}',
      v_quote.pins#>'{routeAdmissionPins,workRouteSelection}') into v_current_authority;
  end if;
  if v_authority->>'quoteId' is distinct from v_quote.id::text
     or v_authority->>'ownerId' is distinct from v_run.user_id::text
     or v_authority->'pins'->'routeAdmissionPins' is distinct from v_quote.pins->'routeAdmissionPins'
     or v_current_authority->'routePins' is distinct from v_quote.pins->'routeAdmissionPins'
     or v_current_authority#>>'{byokSources,0,bindingId}' is distinct from v_quote.pins#>>'{routeAuthoritySource,byokSources,0,bindingId}'
     or v_current_authority#>>'{byokSources,0,providerId}' is distinct from v_quote.pins#>>'{routeAuthoritySource,byokSources,0,providerId}'
     or v_current_authority#>>'{byokSources,0,modelIdentityId}' is distinct from v_quote.pins#>>'{routeAuthoritySource,byokSources,0,modelIdentityId}'
     or v_current_authority#>>'{byokSources,0,requestedModelId}' is distinct from v_quote.pins#>>'{routeAuthoritySource,byokSources,0,requestedModelId}'
     or v_current_authority#>'{byokSources,0,routeBinding}' is distinct from v_quote.pins#>'{routeAuthoritySource,byokSources,0,routeBinding}'
     or v_current_authority#>>'{byokSources,0,credentialHandle,id}' is distinct from v_quote.pins#>>'{routeAuthoritySource,byokSources,0,credentialHandle,id}'
     or v_current_authority#>>'{byokSources,0,credentialHandle,providerKey}' is distinct from v_quote.pins#>>'{routeAuthoritySource,byokSources,0,credentialHandle,providerKey}'
     or v_current_authority#>>'{byokSources,0,credentialHandle,epoch}' is distinct from v_quote.pins#>>'{routeAuthoritySource,byokSources,0,credentialHandle,epoch}'
     or v_current_authority#>'{byokSources,0,entitlement}' is distinct from v_quote.pins#>'{routeAuthoritySource,byokSources,0,entitlement}'
     or v_current_authority->'routeProfile' is distinct from v_quote.pins#>'{routeAuthoritySource,routeProfile}' then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_AUTHORITY_CHANGED' using errcode = 'P0001';
  end if;

  select private.read_byok_credential_data_permissions(
      p_workspace_id,
      coalesce((v_quote.pins#>>'{routeAdmissionPins,workRouteSelection,credentialHandleId}')::uuid,
        (v_quote.pins#>>'{routeAdmissionPins,baseline,credentialHandleId}')::uuid),
      coalesce((v_quote.pins#>>'{routeAdmissionPins,workRouteSelection,credentialEpoch}')::bigint,
        (v_quote.pins#>>'{routeAdmissionPins,baseline,credentialEpoch}')::bigint))
    into v_permissions;

  select jsonb_strip_nulls(jsonb_build_object(
      'schemaVersion',1,
      'deploymentRevisionId',d.id,
      'providerId',d.registry_provider_id,
      'modelIdentityId',d.model_identity_id,
      'requestedModelId',mi.provider_model_id,
      'surfaceId',d.surface_id,
      'apiSurface',d.surface_id,
      'routeRevision',endpoint.config_key,
      'adapterRevision',case d.surface_id
        when 'openai_chat_completions_sse_v1' then 'noitra.openai.chat-completions-sse.v1'
        when 'fireworks_chat_completions_sse_v1' then 'noitra.fireworks.chat-completions-sse.v1'
        when 'anthropic_messages_sse_v1' then 'noitra.anthropic.messages-sse.v1'
        when 'xai_responses_sse_v1' then 'noitra.xai.responses-sse.v1'
        else null end,
      'endpointConfig',jsonb_build_object(
        'schemaVersion',1,'configKey',endpoint.config_key,'providerId',endpoint.provider_id,
        'surfaceId',endpoint.surface_id,'endpointOrigin',endpoint.endpoint_origin,
        'host',endpoint.host,'allowedPathPrefixes',to_jsonb(endpoint.allowed_path_prefixes),
        'routePolicyDigest',endpoint.route_policy_digest,'approvalState',endpoint.approval_state,
        'configDigest',endpoint.config_digest) || case when endpoint.endpoint_path is null
          then '{}'::jsonb else jsonb_build_object('endpointPath',endpoint.endpoint_path) end,
      'capabilityRevisionId',capability.id,
      'capabilityRevisionDigest',capability.revision_digest,
      'contextWindowTokens',(context_limit.value#>>'{value}')::integer,
      'maxOutputTokens',(output_limit.value#>>'{value}')::integer,
      'capabilityValidUntilUtc',least(capability.valid_until,context_limit.valid_until,output_limit.valid_until),
      'deploymentValidUntilUtc',d.valid_until,
      'catalogSnapshotId',catalog.id,
      'catalogValidUntilUtc',catalog.expires_at,
      'routeControlEpoch',control.epoch,
      'routeHealthValidUntilUtc',health.valid_until
    )) into v_runtime
    from public.deployment_revisions d
    join public.provider_model_identities mi
      on mi.provider_id=d.registry_provider_id and mi.id=d.model_identity_id
     and mi.provider_model_id=d.model_id
    join public.registry_endpoint_configs endpoint
      on endpoint.provider_id=d.registry_provider_id and endpoint.config_key=d.endpoint_config_key
     and endpoint.surface_id=d.surface_id and endpoint.config_digest=v_quote.pins#>>'{routeAdmissionPins,baseline,configDigest}'
     and endpoint.approval_state='approved'
    join public.registry_capability_revisions capability
      on capability.id=d.capability_revision_id and capability.deployment_revision_id=d.id
     and capability.state='active' and capability.policy_revision_id=d.policy_revision_id
    join public.registry_capability_assertions context_limit
      on context_limit.capability_revision_id=capability.id
     and context_limit.capability_key='context_window_tokens' and context_limit.status='supported'
     and context_limit.value->>'kind'='integer'
     and context_limit.value#>>'{value}' ~ '^[1-9][0-9]{0,9}$'
     and (context_limit.value#>>'{value}')::numeric between 1 and 2147483647
     and context_limit.valid_until>v_now
    join public.registry_capability_assertions output_limit
      on output_limit.capability_revision_id=capability.id
     and output_limit.capability_key='max_output_tokens' and output_limit.status='supported'
     and output_limit.value->>'kind'='integer'
     and output_limit.value#>>'{value}' ~ '^[1-9][0-9]{0,9}$'
     and (output_limit.value#>>'{value}')::numeric between 1 and 2147483647
     and output_limit.valid_until>v_now
    join public.route_controls control on control.deployment_revision_id=d.id and control.enabled
    join public.registry_route_health health on health.deployment_revision_id=d.id
     and health.state='healthy' and health.valid_until>v_now
    join public.catalog_snapshots catalog on catalog.id=d.catalog_snapshot_id
     and catalog.id=(v_quote.pins#>>'{routeAdmissionPins,catalogSnapshotId}')::uuid
     and catalog.expires_at>v_now
   where d.id=(v_quote.pins#>>'{routeAdmissionPins,baseline,deploymentRevisionId}')::uuid
     and d.registry_provider_id=(v_quote.pins#>>'{routeAuthoritySource,byokSources,0,providerId}')::uuid
     and d.model_identity_id=(v_quote.pins#>>'{routeAuthoritySource,byokSources,0,modelIdentityId}')::uuid
     and d.model_id=v_quote.pins#>>'{routeAuthoritySource,byokSources,0,requestedModelId}'
     and d.lifecycle_state in ('verified','active') and d.valid_until>v_now
     and d.policy_revision_id=(v_quote.pins#>>'{routeAdmissionPins,routingPolicyRevisionId}')::uuid
     and capability.valid_until>v_now and control.epoch<=9007199254740991;
  if v_runtime is null
     or v_runtime->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
     or v_runtime->>'adapterRevision' is null
     or coalesce((v_runtime->>'contextWindowTokens')::integer,0)<1
     or coalesce((v_runtime->>'maxOutputTokens')::integer,0)<1
     or (v_runtime->>'maxOutputTokens')::integer > (v_runtime->>'contextWindowTokens')::integer then
    raise exception 'WORK_BYOK_BASELINE_MODEL_CAPABILITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select jsonb_agg(jsonb_build_object(
      'reservationIdempotencyKey', r.idempotency_key,
      'budgetAccountId', a.id,
      'payerRef', a.payer_ref,
      'resourceUnit', r.resource_unit,
      'periodStartUtc', a.period_start,
      'periodEndUtc', a.period_end,
      'reservedUnits', r.reserved_units::text,
      'state', r.state
    ) order by r.resource_unit)
    into v_holds
    from public.reservations r
    join public.budget_accounts a on a.workspace_id = r.workspace_id and a.id = r.budget_account_id
   where r.workspace_id = p_workspace_id and r.run_id = v_run.id
     and r.lane_id = v_lane.id and r.state = 'held';
  if jsonb_array_length(coalesce(v_holds,'[]'::jsonb)) <> 4
     or exists (select 1 from jsonb_array_elements(v_holds) h(value)
       where h.value->>'payerRef' is distinct from v_quote.pins->>'payerRef') then
    raise exception 'WORK_BYOK_BASELINE_RESOURCE_HOLDS_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_result := jsonb_build_object(
    'schemaVersion',1,'workerId',p_worker,'workspaceId',p_workspace_id,
    'routingJobId',p_routing_job_id,'runId',v_run.id,'laneId',v_lane.id,
    'stageGeneration',v_job.stage_generation,'leaseFence',v_job.fence::text,
    'capturedAtUtc',v_now,'ownerId',v_run.user_id,'quoteId',v_quote.id,
    'intake',jsonb_build_object('digest',v_input.digest,'body',v_input.payload),
    'routeAuthority',v_current_authority,'executionExposure',case when v_run.kind='war_soul'
      then v_quote.pins->'warSoulByokExecutionExposure' else v_quote.pins->'byokExecutionExposure' end,
    'credentialPermissions',v_permissions,'routeRuntime',v_runtime,
    'resourceHolds',v_holds);
  if octet_length(convert_to(v_result::text,'UTF8')) > 524288 then
    raise exception 'WORK_BYOK_BASELINE_ROUTE_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  return v_result;
end
$function$;

CREATE OR REPLACE FUNCTION private.record_execution_attempt_token_fit_v2(p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_lease_fence bigint, p_attempt_id uuid, p_legacy_request_proof_digest text, p_request_proof_body jsonb, p_request_proof_digest text, p_canonical_request_proof bytea, p_evidence_body jsonb, p_evidence_digest text, p_canonical_evidence_body bytea, p_profile_body jsonb, p_profile_digest text, p_canonical_profile_body bytea, p_calibration_body jsonb, p_canonical_calibration_body bytea)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_existing private.execution_attempt_token_fit_v2%rowtype;
  v_proof jsonb := p_request_proof_body;
  v_evidence jsonb := p_evidence_body;
  v_profile jsonb := p_profile_body;
  v_ids jsonb;
  v_expected_ids jsonb;
  v_expected_calibration jsonb;
  v_sample_count integer;
  v_max_error numeric;
  v_max_error_ppm numeric;
  v_margin numeric;
  v_expected_upper numeric;
  v_newest_observation timestamptz;
  v_oldest_observation timestamptz;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_legacy_request_proof_digest is null or p_legacy_request_proof_digest !~ '^[0-9a-f]{64}$'
     or v_proof is null or jsonb_typeof(v_proof) is distinct from 'object'
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_request_proof is null or octet_length(p_canonical_request_proof) not between 1 and 65536
     or convert_from(p_canonical_request_proof,'UTF8')::jsonb is distinct from v_proof
     or encode(extensions.digest(p_canonical_request_proof,'sha256'),'hex') is distinct from p_request_proof_digest
     or v_evidence is null or jsonb_typeof(v_evidence) is distinct from 'object'
     or p_evidence_digest is null or p_evidence_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_evidence_body is null or octet_length(p_canonical_evidence_body) not between 1 and 32768
     or convert_from(p_canonical_evidence_body,'UTF8')::jsonb is distinct from v_evidence
     or encode(extensions.digest(p_canonical_evidence_body,'sha256'),'hex') is distinct from p_evidence_digest
     or v_profile is null or jsonb_typeof(v_profile) is distinct from 'object'
     or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_profile_body is null or octet_length(p_canonical_profile_body) not between 1 and 8192
     or convert_from(p_canonical_profile_body,'UTF8')::jsonb is distinct from v_profile
     or encode(extensions.digest(p_canonical_profile_body,'sha256'),'hex') is distinct from p_profile_digest
     or p_calibration_body is null or jsonb_typeof(p_calibration_body) is distinct from 'object'
     or p_canonical_calibration_body is null or octet_length(p_canonical_calibration_body) not between 1 and 5242880
     or convert_from(p_canonical_calibration_body,'UTF8')::jsonb is distinct from p_calibration_body
     or encode(extensions.digest(p_canonical_calibration_body,'sha256'),'hex') is distinct from v_evidence->>'calibrationDigest' then
    raise exception 'INVALID_EXECUTION_TOKEN_FIT_V2_RECORD' using errcode = 'P0001';
  end if;
  if v_proof->>'schemaVersion' is distinct from '2'
     or v_proof ?& array['schemaVersion','workspaceId','runId','laneId','attemptId','nodeId','bindingGeneration',
       'attemptOrdinal','adapterRevision','routeRevision','providerId','modelIdentityId','requestedModelId',
       'operation','dataPolicyDigest','dataClassificationDigest','requiredDataClasses','endpointConfigDigest',
       'deploymentRevisionId','routeBindingDigest','credentialSourceKind','credentialEpoch','requestPayloadDigest',
       'requestPayloadBytes','maxRequestPayloadBytes','localInputTokenEstimate','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','tokenCounterProfileDigest','calibrationPolicyDigest',
       'calibrationDigest','tokenFitEvidenceDigest','outputSchemaDigest','outputSchemaValidatorRevision',
       'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc'] is not true
     or v_proof - array['schemaVersion','workspaceId','runId','laneId','attemptId','nodeId','bindingGeneration',
       'attemptOrdinal','adapterRevision','routeRevision','providerId','modelIdentityId','requestedModelId',
       'operation','dataPolicyDigest','dataClassificationDigest','requiredDataClasses','endpointConfigDigest',
       'deploymentRevisionId','routeBindingDigest','credentialSourceKind','credentialEpoch','requestPayloadDigest',
       'requestPayloadBytes','maxRequestPayloadBytes','localInputTokenEstimate','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','tokenCounterProfileDigest','calibrationPolicyDigest',
       'calibrationDigest','tokenFitEvidenceDigest','outputSchemaDigest','outputSchemaValidatorRevision',
       'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc','dataClassificationDispatchProof']::text[] <> '{}'::jsonb
     or v_evidence->>'schemaVersion' is distinct from '2'
     or v_evidence ?& array['schemaVersion','assurance','requestPayloadDigest','profileDigest','policyDigest','calibrationDigest',
       'modalityProfileDigest','modalityKinds','localInputTokenEstimate','maximumObservedPositiveErrorTokens',
       'maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds',
       'newestObservationAtUtc','measuredAtUtc','validUntilUtc'] is not true
     or v_evidence - array['schemaVersion','assurance','requestPayloadDigest','profileDigest','policyDigest','calibrationDigest',
       'modalityProfileDigest','modalityKinds','localInputTokenEstimate','maximumObservedPositiveErrorTokens',
       'maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds',
       'newestObservationAtUtc','measuredAtUtc','validUntilUtc']::text[] <> '{}'::jsonb
     or v_evidence->>'assurance' is distinct from 'empirical_margin_not_guarantee'
     or v_proof->>'tokenFitEvidenceDigest' is distinct from p_evidence_digest
     or v_proof->>'tokenCounterProfileDigest' is distinct from p_profile_digest
     or v_proof->>'calibrationDigest' is distinct from v_evidence->>'calibrationDigest'
     or v_proof->>'calibrationPolicyDigest' is distinct from v_evidence->>'policyDigest'
     or v_evidence->>'profileDigest' is distinct from p_profile_digest
     or v_evidence->>'requestPayloadDigest' is distinct from v_proof->>'requestPayloadDigest'
     or v_evidence->>'localInputTokenEstimate' is distinct from v_proof->>'localInputTokenEstimate'
     or v_evidence->>'inputTokenUpperBound' is distinct from v_proof->>'inputTokenUpperBound'
     or v_evidence->>'maxInputTokens' is distinct from v_proof->>'maxInputTokens'
     or v_evidence->>'reservedOutputTokens' is distinct from v_proof->>'reservedOutputTokens'
     or v_evidence->>'maxOutputTokens' is distinct from v_proof->>'maxOutputTokens'
     or v_evidence->>'contextWindowTokens' is distinct from v_proof->>'contextWindowTokens'
     or v_profile->>'schemaVersion' is distinct from '1'
     or v_profile ?& array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface','routeRevision',
       'adapterRevision','serializerRevision','tokenizerRevision','modalityKinds','modalityProfileDigest'] is not true
     or v_profile - array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface','routeRevision',
       'adapterRevision','serializerRevision','tokenizerRevision','modalityKinds','modalityProfileDigest']::text[] <> '{}'::jsonb
     or v_profile->>'providerId' is distinct from v_proof->>'providerId'
     or v_profile->>'requestedModelId' is distinct from v_proof->>'requestedModelId'
     or v_profile->>'modelRevision' is distinct from v_proof->>'deploymentRevisionId'
     or v_profile->>'routeRevision' is distinct from v_proof->>'routeRevision'
     or v_profile->>'adapterRevision' is distinct from v_proof->>'adapterRevision'
     or v_profile->>'serializerRevision' is distinct from 'noitra-provider-request-json-c14n-v1'
     or v_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or v_profile->>'modalityProfileDigest' is distinct from encode(extensions.digest(
       convert_to('{"modalityKinds":["text"],"schemaVersion":1}','UTF8'),'sha256'),'hex')
     or v_profile->>'modalityProfileDigest' is distinct from v_evidence->>'modalityProfileDigest'
     or v_profile->'modalityKinds' is distinct from v_evidence->'modalityKinds'
     or v_profile->>'apiSurface' is null
     or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' not like 'tiktoken-1.0.22:%:model_mapped_tiktoken'))
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'fireworks_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.fireworks.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or v_evidence->>'sampleCount' is null or v_evidence->>'sampleCount' !~ '^(8|[1-9][0-9]{1,4})$'
     or (v_evidence->>'sampleCount')::integer > 20000
     or jsonb_typeof(v_evidence->'localInputTokenEstimate') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maximumObservedPositiveErrorTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maximumObservedPositiveErrorPpm') is distinct from 'number'
     or jsonb_typeof(v_evidence->'appliedSafetyMarginTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'inputTokenUpperBound') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maxInputTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'reservedOutputTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maxOutputTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'contextWindowTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'newestObservationAtUtc') is distinct from 'string'
     or jsonb_typeof(v_evidence->'measuredAtUtc') is distinct from 'string'
     or jsonb_typeof(v_evidence->'validUntilUtc') is distinct from 'string'
     or (v_evidence->>'localInputTokenEstimate') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maximumObservedPositiveErrorTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maximumObservedPositiveErrorPpm') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'appliedSafetyMarginTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'inputTokenUpperBound') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maxInputTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'reservedOutputTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maxOutputTokens') !~ '^[1-9][0-9]{0,9}$'
     or (v_evidence->>'contextWindowTokens') !~ '^[1-9][0-9]{0,9}$'
     or jsonb_typeof(v_evidence->'contributingObservationIds') is distinct from 'array'
     or jsonb_array_length(v_evidence->'contributingObservationIds') <> (v_evidence->>'sampleCount')::integer
     or p_calibration_body->>'schemaVersion' is distinct from '1'
     or p_calibration_body->>'assurance' is distinct from 'empirical_margin_not_guarantee'
     or p_calibration_body->>'profileDigest' is distinct from p_profile_digest
     or p_calibration_body->>'policyDigest' is distinct from v_evidence->>'policyDigest'
     or jsonb_typeof(p_calibration_body->'observations') is distinct from 'array'
     or jsonb_array_length(p_calibration_body->'observations') <> (v_evidence->>'sampleCount')::integer then
    raise exception 'EXECUTION_TOKEN_FIT_V2_BINDING_MISMATCH' using errcode = '23514';
  end if;

  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_V2_LEASE_LOST' using errcode = 'P0001';
  end if;
  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id or v_attempt.stage_generation <> v_job.stage_generation
     or v_attempt.node_id <> v_job.node_id or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'prepared' or v_attempt.finished_at is not null
     or v_attempt.request_proof_digest <> p_legacy_request_proof_digest
     or v_attempt.request_proof_body->>'requestPayloadDigest' is distinct from v_proof->>'requestPayloadDigest'
     or v_attempt.request_proof_body->>'workspaceId' is distinct from v_proof->>'workspaceId'
     or v_attempt.request_proof_body->>'runId' is distinct from v_proof->>'runId'
     or v_attempt.request_proof_body->>'laneId' is distinct from v_proof->>'laneId'
     or v_attempt.request_proof_body->>'attemptId' is distinct from v_proof->>'attemptId'
     or v_attempt.request_proof_body->>'nodeId' is distinct from v_proof->>'nodeId'
     or v_attempt.request_proof_body->>'bindingGeneration' is distinct from v_proof->>'bindingGeneration'
     or v_attempt.request_proof_body->>'attemptOrdinal' is distinct from v_proof->>'attemptOrdinal'
     or v_attempt.request_proof_body->>'adapterRevision' is distinct from v_proof->>'adapterRevision'
     or v_attempt.request_proof_body->>'providerId' is distinct from v_proof->>'providerId'
     or v_attempt.request_proof_body->>'modelIdentityId' is distinct from v_proof->>'modelIdentityId'
     or v_attempt.request_proof_body->>'requestedModelId' is distinct from v_proof->>'requestedModelId'
     or v_attempt.request_proof_body->>'operation' is distinct from v_proof->>'operation'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_proof->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataClassificationDigest' is distinct from v_proof->>'dataClassificationDigest'
     or v_attempt.request_proof_body->'dataClassificationDispatchProof' is distinct from v_proof->'dataClassificationDispatchProof'
     or v_attempt.request_proof_body->'requiredDataClasses' is distinct from v_proof->'requiredDataClasses'
     or v_attempt.request_proof_body->>'endpointConfigDigest' is distinct from v_proof->>'endpointConfigDigest'
     or v_attempt.request_proof_body->>'deploymentRevisionId' is distinct from v_proof->>'deploymentRevisionId'
     or v_attempt.request_proof_body->>'routeBindingDigest' is distinct from v_proof->>'routeBindingDigest'
     or v_attempt.request_proof_body->>'credentialSourceKind' is distinct from v_proof->>'credentialSourceKind'
     or v_attempt.request_proof_body->>'credentialEpoch' is distinct from v_proof->>'credentialEpoch'
     or v_attempt.request_proof_body->>'requestPayloadBytes' is distinct from v_proof->>'requestPayloadBytes'
     or v_attempt.request_proof_body->>'maxRequestPayloadBytes' is distinct from v_proof->>'maxRequestPayloadBytes'
     or v_attempt.request_proof_body->>'maxInputTokens' is distinct from v_proof->>'maxInputTokens'
     or v_attempt.request_proof_body->>'reservedOutputTokens' is distinct from v_proof->>'reservedOutputTokens'
     or v_attempt.request_proof_body->>'maxOutputTokens' is distinct from v_proof->>'maxOutputTokens'
     or v_attempt.request_proof_body->>'contextWindowTokens' is distinct from v_proof->>'contextWindowTokens'
     or v_attempt.request_proof_body->>'outputSchemaDigest' is distinct from v_proof->>'outputSchemaDigest'
     or v_attempt.request_proof_body->>'outputSchemaValidatorRevision' is distinct from v_proof->>'outputSchemaValidatorRevision'
     or v_attempt.request_proof_body->>'allowedOutputBytes' is distinct from v_proof->>'allowedOutputBytes'
     or v_attempt.request_proof_body->>'allowedOutputTokens' is distinct from v_proof->>'allowedOutputTokens'
     or v_attempt.request_proof_body->>'deadlineUtc' is distinct from v_proof->>'deadlineUtc'
     or (v_proof->>'inputTokenUpperBound')::numeric > (v_attempt.request_proof_body->>'maxInputTokens')::numeric
     or (v_proof->>'inputTokenUpperBound')::numeric + (v_proof->>'reservedOutputTokens')::numeric
          > (v_proof->>'contextWindowTokens')::numeric
     or v_proof->>'createdAtUtc' is null or (v_proof->>'createdAtUtc')::timestamptz > v_now
     or (v_proof->>'deadlineUtc')::timestamptz <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_V2_ATTEMPT_MISMATCH' using errcode = '23514';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_TOKEN_FIT_V2_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id;
  if not found or v_node.execution_kind <> 'model'
     or v_node.route_revision is distinct from v_proof->>'routeRevision'
     or v_node.bound_node->>'adapterRevision' is distinct from v_proof->>'adapterRevision'
     or v_node.deployment_revision_id::text is distinct from v_proof->>'deploymentRevisionId'
     or v_node.bound_node->>'operation' is distinct from v_proof->>'operation' then
    raise exception 'EXECUTION_TOKEN_FIT_V2_ROUTE_MISMATCH' using errcode = '23514';
  end if;

  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or v_policy.policy_digest is distinct from v_evidence->>'policyDigest'
     or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= v_now
     or (v_evidence->>'validUntilUtc')::timestamptz <= v_now
     or (v_evidence->>'validUntilUtc')::timestamptz > (v_policy.policy_body->>'validUntilUtc')::timestamptz
     or (v_evidence->>'measuredAtUtc')::timestamptz is distinct from (v_proof->>'createdAtUtc')::timestamptz
     or (v_evidence->>'newestObservationAtUtc')::timestamptz > (v_evidence->>'measuredAtUtc')::timestamptz
     or (v_evidence->>'sampleCount')::integer < (v_policy.policy_body->>'minimumSampleCount')::integer then
    raise exception 'EXECUTION_TOKEN_FIT_V2_POLICY_STALE' using errcode = '23514';
  end if;

  v_ids := v_evidence->'contributingObservationIds';
  if exists (select 1 from (
      select x.value #>> '{}' as observation_id,
        lag(x.value #>> '{}') over (order by x.ordinality) as prior_id
      from jsonb_array_elements(v_ids) with ordinality x(value,ordinality)
    ) ids where observation_id is null or observation_id !~ '^[0-9a-f-]{36}$'
      or prior_id is not null and prior_id collate "C" >= observation_id collate "C") then
    raise exception 'EXECUTION_TOKEN_FIT_V2_SAMPLE_IDS_INVALID' using errcode = '23514';
  end if;

  with ranked_source as (
    select s.observation_id,s.observation_canonical_body,
      row_number() over (order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc) as sample_rank,
      sum(octet_length(s.observation_canonical_body)) over (
        order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc
      ) as cumulative_bytes
    from private.execution_token_fit_calibration_samples s
    where s.workspace_id = p_workspace_id and s.profile_digest = p_profile_digest
      and s.created_at <= (v_proof->>'createdAtUtc')::timestamptz
      and s.created_at >= (v_proof->>'createdAtUtc')::timestamptz - make_interval(secs =>
        ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz <= (v_proof->>'createdAtUtc')::timestamptz
      and (s.observation_body->>'observedAtUtc')::timestamptz > (v_proof->>'createdAtUtc')::timestamptz
        - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
  ), bounded_source as (
    select observation_id from ranked_source where sample_rank <= 20000 and cumulative_bytes <= 5242880
  )
  select coalesce(jsonb_agg(to_jsonb(observation_id) order by observation_id),'[]'::jsonb)
    into v_expected_ids from bounded_source;
  with selected as (
    select s.observation_id,s.observation_body,
      greatest((s.observation_body->>'providerReportedInputTokens')::numeric
        - (s.observation_body->>'localInputTokenEstimate')::numeric,0) as positive_error,
      ceil(greatest((s.observation_body->>'providerReportedInputTokens')::numeric
        - (s.observation_body->>'localInputTokenEstimate')::numeric,0) * 1000000
        / greatest((s.observation_body->>'localInputTokenEstimate')::numeric,1)) as error_ppm
    from private.execution_token_fit_calibration_samples s
    where s.workspace_id = p_workspace_id and s.profile_digest = p_profile_digest
      and s.observation_id in (select x.value #>> '{}' from jsonb_array_elements(v_ids) x(value))
      and (s.observation_body->>'observedAtUtc')::timestamptz <= (v_proof->>'createdAtUtc')::timestamptz
      and (s.observation_body->>'observedAtUtc')::timestamptz >
        (v_proof->>'createdAtUtc')::timestamptz - make_interval(secs =>
          ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
  )
  select count(*)::integer,coalesce(max(positive_error),0),coalesce(max(error_ppm),0),
    max((observation_body->>'observedAtUtc')::timestamptz),
    min((observation_body->>'observedAtUtc')::timestamptz),
    coalesce(jsonb_agg(jsonb_build_object('observationId',observation_id,
      'attemptId',observation_body->>'attemptId','requestPayloadDigest',observation_body->>'requestPayloadDigest',
      'sourceDigest',observation_body->>'sourceDigest','providerReportedInputTokens',(observation_body->>'providerReportedInputTokens')::integer,
      'localInputTokenEstimate',(observation_body->>'localInputTokenEstimate')::integer,'observedAtUtc',observation_body->>'observedAtUtc')
      order by observation_id),'[]'::jsonb)
    into v_sample_count,v_max_error,v_max_error_ppm,v_newest_observation,v_oldest_observation,v_expected_calibration
  from selected;
  v_expected_calibration := jsonb_build_object('schemaVersion',1,'assurance','empirical_margin_not_guarantee',
    'profileDigest',p_profile_digest,'policyDigest',v_policy.policy_digest,'observations',v_expected_calibration);
  if v_sample_count <> (v_evidence->>'sampleCount')::integer
     or v_sample_count < (v_policy.policy_body->>'minimumSampleCount')::integer
     or v_ids is distinct from v_expected_ids
     or p_calibration_body is distinct from v_expected_calibration
     or (v_evidence->>'maximumObservedPositiveErrorTokens')::numeric <> v_max_error
     or (v_evidence->>'maximumObservedPositiveErrorPpm')::numeric <> v_max_error_ppm
     or (v_evidence->>'newestObservationAtUtc')::timestamptz is distinct from v_newest_observation
     or (v_evidence->>'validUntilUtc')::timestamptz is distinct from least(
       (v_policy.policy_body->>'validUntilUtc')::timestamptz,
       v_oldest_observation + make_interval(secs =>
         ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)) then
    raise exception 'EXECUTION_TOKEN_FIT_V2_SAMPLE_SET_MISMATCH' using errcode = '23514';
  end if;
  v_margin := (v_policy.policy_body->>'safetyMarginTokens')::numeric
    + ceil((v_evidence->>'localInputTokenEstimate')::numeric
      * (v_policy.policy_body->>'safetyMarginPpm')::numeric / 1000000);
  v_expected_upper := (v_evidence->>'localInputTokenEstimate')::numeric
    + greatest(v_max_error,ceil((v_evidence->>'localInputTokenEstimate')::numeric * v_max_error_ppm / 1000000))
    + v_margin;
  if (v_evidence->>'appliedSafetyMarginTokens')::numeric <> v_margin
     or (v_evidence->>'inputTokenUpperBound')::numeric <> v_expected_upper
     or v_expected_upper > 2147483647
     or v_expected_upper > (v_proof->>'maxInputTokens')::numeric
     or v_expected_upper + (v_proof->>'reservedOutputTokens')::numeric > (v_proof->>'contextWindowTokens')::numeric then
    raise exception 'EXECUTION_TOKEN_FIT_V2_CONTEXT_UNCERTAIN' using errcode = '23514';
  end if;

  select * into v_existing from private.execution_attempt_token_fit_v2 x
   where x.workspace_id = p_workspace_id and x.attempt_id = p_attempt_id;
  if found then
    if v_existing.legacy_request_proof_digest = p_legacy_request_proof_digest
       and v_existing.request_proof_digest = p_request_proof_digest
       and v_existing.evidence_digest = p_evidence_digest and v_existing.profile_digest = p_profile_digest
       and v_existing.calibration_digest = v_evidence->>'calibrationDigest'
       and v_existing.request_proof_body = v_proof and v_existing.evidence_body = v_evidence and v_existing.profile_body = v_profile then
      return jsonb_build_object('schemaVersion',2,'attemptId',p_attempt_id,'requestProofDigest',p_request_proof_digest,
        'evidenceDigest',p_evidence_digest,'profileDigest',p_profile_digest,'replayed',true);
    end if;
    raise exception 'EXECUTION_TOKEN_FIT_V2_CONFLICT' using errcode = '23514';
  end if;
  insert into private.execution_attempt_token_fit_v2(workspace_id,attempt_id,legacy_request_proof_digest,
    request_proof_body,request_proof_digest,canonical_request_proof,evidence_body,evidence_digest,
    canonical_evidence_body,profile_body,profile_digest,canonical_profile_body,calibration_digest)
  values (p_workspace_id,p_attempt_id,p_legacy_request_proof_digest,v_proof,p_request_proof_digest,
    p_canonical_request_proof,v_evidence,p_evidence_digest,p_canonical_evidence_body,v_profile,p_profile_digest,
    p_canonical_profile_body,v_evidence->>'calibrationDigest');
  return jsonb_build_object('schemaVersion',2,'attemptId',p_attempt_id,'requestProofDigest',p_request_proof_digest,
    'evidenceDigest',p_evidence_digest,'profileDigest',p_profile_digest,'replayed',false);
end
$function$;

CREATE OR REPLACE FUNCTION private.record_execution_token_fit_calibration_sample(p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_lease_fence bigint, p_attempt_id uuid, p_profile_body jsonb, p_profile_digest text, p_profile_canonical_body bytea, p_observation_body jsonb, p_observation_digest text, p_observation_canonical_body bytea)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_existing private.execution_token_fit_calibration_samples%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_profile jsonb := p_profile_body;
  v_observation jsonb := p_observation_body;
  v_count integer;
  v_bytes bigint;
  v_last_seq integer;
  v_input_tokens numeric;
  v_duplicate_component boolean;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or jsonb_typeof(v_profile) is distinct from 'object'
     or jsonb_typeof(v_observation) is distinct from 'object'
     or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or p_observation_digest is null or p_observation_digest !~ '^[0-9a-f]{64}$'
     or p_profile_canonical_body is null or octet_length(p_profile_canonical_body) not between 1 and 8192
     or p_observation_canonical_body is null or octet_length(p_observation_canonical_body) not between 1 and 8192
     or convert_from(p_profile_canonical_body,'UTF8')::jsonb is distinct from v_profile
     or convert_from(p_observation_canonical_body,'UTF8')::jsonb is distinct from v_observation
     or encode(extensions.digest(p_profile_canonical_body,'sha256'),'hex') is distinct from p_profile_digest
     or encode(extensions.digest(p_observation_canonical_body,'sha256'),'hex') is distinct from p_observation_digest
     or v_profile - array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
          'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
          'modalityProfileDigest']::text[] <> '{}'::jsonb
     or v_profile ?& array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
          'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
          'modalityProfileDigest'] is not true
     or v_observation - array['observationId','attemptId','requestPayloadDigest','sourceDigest','profileDigest',
          'modalityProfileDigest','localInputTokenEstimate','providerReportedInputTokens','observedAtUtc']::text[] <> '{}'::jsonb
     or v_observation ?& array['observationId','attemptId','requestPayloadDigest','sourceDigest','profileDigest',
          'modalityProfileDigest','localInputTokenEstimate','providerReportedInputTokens','observedAtUtc'] is not true
     or v_profile->>'schemaVersion' <> '1'
     or v_profile->>'providerId' is null
     or v_profile->>'providerId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_profile->>'modelRevision' is null
     or v_profile->>'modelRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'requestedModelId' is null or length(v_profile->>'requestedModelId') not between 1 and 512
     or v_profile->>'apiSurface' is null
     or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
     or v_profile->>'routeRevision' is null
     or v_profile->>'routeRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'adapterRevision' is null
     or v_profile->>'adapterRevision' not in ('noitra.openai.chat-completions-sse.v1','noitra.fireworks.chat-completions-sse.v1','noitra.anthropic.messages-sse.v1','noitra.xai.responses-sse.v1')
     or v_profile->>'serializerRevision' is null
     or v_profile->>'serializerRevision' <> 'noitra-provider-request-json-c14n-v1'
     or v_profile->>'tokenizerRevision' is null
     or v_profile->>'tokenizerRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'
     or v_profile->>'modalityProfileDigest' is distinct from encode(extensions.digest(
          convert_to('{"modalityKinds":["text"],"schemaVersion":1}','UTF8'),'sha256'),'hex')
     or v_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or v_observation->>'observationId' is distinct from p_attempt_id::text
     or v_observation->>'attemptId' is distinct from p_attempt_id::text
     or v_observation->>'requestPayloadDigest' is null
     or v_observation->>'requestPayloadDigest' !~ '^[0-9a-f]{64}$'
     or v_observation->>'sourceDigest' is null
     or v_observation->>'sourceDigest' !~ '^[0-9a-f]{64}$'
     or v_observation->>'profileDigest' is distinct from p_profile_digest
     or v_observation->>'modalityProfileDigest' is distinct from v_profile->>'modalityProfileDigest'
     or v_observation->>'localInputTokenEstimate' is null
     or v_observation->>'localInputTokenEstimate' !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_observation->>'localInputTokenEstimate')::numeric > 2147483647
     or v_observation->>'providerReportedInputTokens' is null
     or v_observation->>'providerReportedInputTokens' !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_observation->>'providerReportedInputTokens')::numeric > 2147483647
     or v_observation->>'observedAtUtc' is null
     or not pg_catalog.isfinite((v_observation->>'observedAtUtc')::timestamptz)
     or (v_observation->>'observedAtUtc')::timestamptz > v_now then
    raise exception 'INVALID_TOKEN_FIT_CALIBRATION_SAMPLE' using errcode = 'P0001';
  end if;
  if (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1')
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1')
     or (v_profile->>'apiSurface' = 'fireworks_chat_completions_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.fireworks.chat-completions-sse.v1')
     or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1')
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
        and v_profile->>'tokenizerRevision' not like 'tiktoken-1.0.22:%:model_mapped_tiktoken')
     or (v_profile->>'apiSurface' in ('fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
        and v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken') then
    raise exception 'TOKEN_FIT_CALIBRATION_PROFILE_UNSUPPORTED' using errcode = '23514';
  end if;

  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now
     or v_job.workspace_id <> p_workspace_id then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for share;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'finished' or v_attempt.finished_at is null
     or v_attempt.request_payload_digest <> v_observation->>'requestPayloadDigest'
     or v_attempt.request_proof_body->>'providerId' <> v_profile->>'providerId'
     or v_attempt.request_proof_body->>'requestedModelId' <> v_profile->>'requestedModelId'
     or v_attempt.request_proof_body->>'deploymentRevisionId' <> v_profile->>'modelRevision'
     or v_attempt.request_proof_body->>'adapterRevision' <> v_profile->>'adapterRevision'
     or v_attempt.request_proof_body->>'requestPayloadDigest' <> v_observation->>'requestPayloadDigest'
     or (v_observation->>'observedAtUtc')::timestamptz < v_attempt.created_at then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_ATTEMPT_MISMATCH' using errcode = '23514';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (
       select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id;
  if not found or v_node.execution_kind <> 'model'
     or v_node.bound_node->>'routeRevision' is distinct from v_profile->>'routeRevision'
     or v_profile->>'providerId' is distinct from v_attempt.request_proof_body->>'providerId'
     or v_attempt.request_proof_body->>'schemaVersion' <> '1'
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1')
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1')
     or (v_profile->>'apiSurface' = 'fireworks_chat_completions_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.fireworks.chat-completions-sse.v1')
     or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1') then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_ROUTE_MISMATCH' using errcode = '23514';
  end if;

  select count(*)::integer,
         coalesce(sum(octet_length(convert_to(o.metadata::text,'UTF8'))),0)::bigint,
         coalesce(max(o.observation_seq),0)::integer
    into v_count,v_bytes,v_last_seq
    from private.execution_attempt_observations o
   where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id;
  if v_count < 3 or v_count > 20000 or v_bytes > 5242880 or v_last_seq <> v_count
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.observation_seq = 1 and o.frame_kind = 'opened')
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.observation_seq = v_last_seq and o.frame_kind = 'terminal')
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.frame_kind in ('opened','terminal')
         and o.metadata#>>'{frame,observedModelDigest}' = encode(extensions.digest(
           convert_to(v_attempt.request_proof_body->>'requestedModelId','UTF8'),'sha256'),'hex'))
     or exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.frame_kind in ('opened','terminal')
         and o.metadata#>>'{frame,observedModelDigest}' is not null
         and o.metadata#>>'{frame,observedModelDigest}' <> encode(extensions.digest(
           convert_to(v_attempt.request_proof_body->>'requestedModelId','UTF8'),'sha256'),'hex')) then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_USAGE_UNVERIFIED' using errcode = '23514';
  end if;

  with usage_rows as (
    select o.observation_seq as seq, o.metadata#>>'{frame,aggregation}' as aggregation, q.value
      from private.execution_attempt_observations o
      cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
     where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
       and o.frame_kind = 'usage'
  ), relevant as (
    select seq,aggregation,value,
           value->>'canonicalCategory' as category,
           value->>'scope' as scope,
           value->>'unit' as unit,
           value->>'observationKey' as observation_key,
           (value->>'amount')::numeric as amount
      from usage_rows
     where value->>'scope' = 'request_input' and value->>'unit' = 'token'
  ), totals as (
    select category,scope,unit,
           case when count(*) filter (where aggregation in ('snapshot','final')) > 0 then
             (array_agg(amount order by seq desc) filter (where aggregation in ('snapshot','final')))[1]
           else sum(amount) filter (where aggregation = 'delta') end as amount,
           count(*) filter (where aggregation = 'delta') as delta_count,
           count(*) filter (where aggregation in ('snapshot','final')) as counter_count,
           max(seq) filter (where aggregation = 'delta') as last_delta_seq,
           min(seq) filter (where aggregation in ('snapshot','final')) as first_counter_seq
      from relevant
     group by category,scope,unit
  ), final_components as (
    select * from totals
     where category in ('input_tokens','cached_input_tokens','cache_creation_input_tokens')
       and scope = 'request_input' and unit = 'token'
  )
  select coalesce(sum(amount),0) into v_input_tokens from final_components;
  with usage_rows as (
    select o.observation_seq as seq,o.metadata#>>'{frame,aggregation}' as aggregation,q.value,
           q.value->>'canonicalCategory' as category,q.value->>'scope' as scope,
           q.value->>'unit' as unit,q.value->>'observationKey' as observation_key
      from private.execution_attempt_observations o
      cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
     where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id and o.frame_kind = 'usage'
  ), counter_components as (
    select distinct on (r.category,r.scope,r.unit) r.observation_key from usage_rows r
     where r.scope = 'request_input' and r.unit = 'token' and r.aggregation in ('snapshot','final')
     order by r.category,r.scope,r.unit,r.seq desc
  ), final_components as (
    select r.observation_key from usage_rows r
     where r.scope = 'request_input' and r.unit = 'token' and r.aggregation = 'delta'
       and not exists (select 1 from usage_rows c where c.category = r.category
         and c.scope = r.scope and c.unit = r.unit and c.aggregation in ('snapshot','final'))
    union all
    select observation_key from counter_components
  )
  select count(*) <> count(distinct observation_key) into v_duplicate_component from final_components;
  if v_input_tokens <= 0 or v_input_tokens > 2147483647
     or coalesce(v_duplicate_component,true)
     or exists (select 1 from private.execution_attempt_observations o
       cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id and o.frame_kind = 'usage'
         and q.value->>'scope' = 'request_input' and q.value->>'unit' = 'token'
         and q.value->>'canonicalCategory' not in ('input_tokens','cached_input_tokens','cache_creation_input_tokens'))
     or exists (select 1 from (
       select category,scope,unit,
              max(seq) filter (where aggregation = 'delta') as last_delta_seq,
              min(seq) filter (where aggregation in ('snapshot','final')) as first_counter_seq
         from (select o.observation_seq as seq,o.metadata#>>'{frame,aggregation}' as aggregation,
                      q.value->>'canonicalCategory' as category,q.value->>'scope' as scope,q.value->>'unit' as unit
                 from private.execution_attempt_observations o
                 cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
                where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id and o.frame_kind = 'usage') r
        group by category,scope,unit) m
       where last_delta_seq is not null and first_counter_seq is not null and last_delta_seq > first_counter_seq)
     or (v_observation->>'providerReportedInputTokens')::numeric <> v_input_tokens then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_TOKEN_TOTAL_MISMATCH' using errcode = '23514';
  end if;

  select * into v_existing from private.execution_token_fit_calibration_samples s
   where s.workspace_id = p_workspace_id and s.attempt_id = p_attempt_id;
  if found then
    if v_existing.profile_digest = p_profile_digest and v_existing.observation_digest = p_observation_digest
       and v_existing.profile_canonical_body = p_profile_canonical_body
       and v_existing.observation_canonical_body = p_observation_canonical_body then
      return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'profileDigest',p_profile_digest,
        'observationDigest',p_observation_digest,'replayed',true);
    end if;
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_CONFLICT' using errcode = '23514';
  end if;
  insert into private.execution_token_fit_calibration_samples(
    workspace_id,attempt_id,observation_id,profile_body,profile_canonical_body,profile_digest,
    observation_body,observation_canonical_body,observation_digest)
  values (p_workspace_id,p_attempt_id,p_attempt_id,v_profile,p_profile_canonical_body,p_profile_digest,
    v_observation,p_observation_canonical_body,p_observation_digest);
  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'profileDigest',p_profile_digest,
    'observationDigest',p_observation_digest,'replayed',false);
end
$function$;
reset role;
commit;
