begin;
set local role noitra_rpc_owner;

-- Exact owner-requested model imports replace catalog-wide identity review.
-- The imported deployment remains a non-routable candidate.
create or replace function private.import_registry_provider_partition_candidate_v1(
  p_workspace_id uuid,
  p_actor_id uuid,
  p_sync_job_id uuid,
  p_scan_fence bigint,
  p_source_manifest_id uuid,
  p_bundle jsonb,
  p_canonical_bundle bytea,
  p_charge_rules_canonical jsonb,
  p_bundle_digest text,
  p_reason_code text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_completion public.registry_scan_completions%rowtype;
  v_manifest public.registry_source_manifests%rowtype;
  v_review public.registry_model_identity_reviews%rowtype;
  v_provider public.registry_providers%rowtype;
  v_identity jsonb;
  v_candidate jsonb;
  v_observation jsonb;
  v_route jsonb;
  v_deployment jsonb;
  v_capability jsonb;
  v_assertion jsonb;
  v_tariff jsonb;
  v_charge_rules jsonb;
  v_rate jsonb;
  v_endpoint jsonb;
  v_deployment_id uuid;
  v_capability_id uuid;
  v_tariff_id uuid;
  v_partition_id uuid;
  v_existing_import private.registry_provider_partition_candidate_imports%rowtype;
  v_candidate_count integer;
  v_selected_model_id text;
  v_selected_identity_id uuid;
  v_selected_inventory_candidate public.registry_model_inventory_candidates%rowtype;
  v_expected_count integer;
  v_route_count integer;
  v_observation_count integer;
  v_identity_set_digest text;
  v_digest text;
  v_display_name text;
  v_observed_at timestamptz;
  v_valid_until timestamptz;
  v_effective_time jsonb;
  v_currency text;
  v_source_uri text;
  v_charge_rules_canonical_text text;
  v_line_key text;
  v_assertion_value jsonb;
  v_import_id uuid;
begin
  if p_workspace_id is null or p_actor_id is null or p_sync_job_id is null
     or p_scan_fence is null or p_scan_fence < 1 or p_source_manifest_id is null
     or p_bundle is null or pg_catalog.jsonb_typeof(p_bundle) is distinct from 'object'
     or p_canonical_bundle is null or pg_catalog.octet_length(p_canonical_bundle) not between 1 and 16777216
     or p_charge_rules_canonical is null or pg_catalog.jsonb_typeof(p_charge_rules_canonical) is distinct from 'object'
     or p_bundle_digest is null or p_bundle_digest !~ '^[0-9a-f]{64}$'
     or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$'
     or pg_catalog.convert_from(p_canonical_bundle, 'UTF8')::jsonb is distinct from p_bundle
     or pg_catalog.encode(extensions.digest(p_canonical_bundle, 'sha256'), 'hex') is distinct from p_bundle_digest then
    raise exception 'INVALID_REGISTRY_PARTITION_IMPORT' using errcode = 'P0001';
  end if;
  if pg_catalog.octet_length(pg_catalog.convert_to(p_bundle::text, 'UTF8')) > 16777216
     or (p_bundle - array['schemaVersion','providerId','providerKey','inventoryScopeDigest',
          'inventoryObservationIds','expectedModelIdentities','inventoryCandidates','observations','routeCandidates']) <> '{}'::jsonb
     or not (p_bundle ?& array['schemaVersion','providerId','providerKey','inventoryScopeDigest',
          'inventoryObservationIds','expectedModelIdentities','inventoryCandidates','observations','routeCandidates'])
     or p_bundle->>'schemaVersion' <> '1'
     or pg_catalog.jsonb_typeof(p_bundle->'inventoryObservationIds') is distinct from 'array'
     or pg_catalog.jsonb_typeof(p_bundle->'expectedModelIdentities') is distinct from 'array'
     or pg_catalog.jsonb_typeof(p_bundle->'inventoryCandidates') is distinct from 'array'
     or pg_catalog.jsonb_typeof(p_bundle->'observations') is distinct from 'array'
     or pg_catalog.jsonb_typeof(p_bundle->'routeCandidates') is distinct from 'array'
     or pg_catalog.jsonb_array_length(p_bundle->'expectedModelIdentities') not between 1 and 50000
     or pg_catalog.jsonb_array_length(p_bundle->'inventoryCandidates') not between 1 and 50000
     or pg_catalog.jsonb_array_length(p_bundle->'inventoryObservationIds') not between 1 and 256
     or pg_catalog.jsonb_array_length(p_bundle->'observations') not between 1 and 10000
     or pg_catalog.jsonb_array_length(p_bundle->'routeCandidates') > 50000
     or pg_catalog.jsonb_typeof(p_bundle->'providerId') is distinct from 'string'
     or p_bundle->>'providerId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_bundle->>'inventoryScopeDigest' !~ '^[0-9a-f]{64}$' then
    raise exception 'REGISTRY_PARTITION_BUNDLE_INVALID' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.workspaces w
    join public.memberships m on m.workspace_id = w.id
    where w.id = p_workspace_id and w.state = 'active'
      and m.user_id = p_actor_id and m.state = 'active' and m.role = 'owner'
  ) then
    raise exception 'REGISTRY_PARTITION_IMPORT_FORBIDDEN' using errcode = 'P0001';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'registry-partition-candidate-import:' || p_workspace_id::text || ':' || p_sync_job_id::text || ':'
      || p_scan_fence::text || ':' || p_source_manifest_id::text || ':' || p_bundle_digest, 0));

  select * into v_completion from public.registry_scan_completions c
   where c.sync_job_id = p_sync_job_id and c.scan_fence = p_scan_fence for share;
  if not found or v_completion.provider_id <> (p_bundle->>'providerId')::uuid
     or v_completion.source_scope_digest <> p_bundle->>'inventoryScopeDigest'
     or p_source_manifest_id <> all(v_completion.manifest_ids) then
    raise exception 'REGISTRY_PARTITION_SCAN_BINDING_MISMATCH' using errcode = 'P0001';
  end if;
  select * into v_manifest from public.registry_source_manifests m
   where m.id = p_source_manifest_id and m.provider_id = v_completion.provider_id
     and m.coverage_scope_digest = v_completion.source_scope_digest and m.approval_state = 'approved'
     and m.credential_role is null;
  if not found then raise exception 'REGISTRY_PARTITION_MANIFEST_NOT_APPROVED' using errcode = 'P0001'; end if;
  select * into v_provider from public.registry_providers p where p.id = v_completion.provider_id;
  if not found or v_provider.provider_key <> p_bundle->>'providerKey' then
    raise exception 'REGISTRY_PARTITION_PROVIDER_MISMATCH' using errcode = 'P0001';
  end if;

  select count(*)::integer,
         pg_catalog.encode(extensions.digest(pg_catalog.convert_to(
           coalesce(pg_catalog.string_agg(c.candidate_digest, E'\n' order by c.model_id), ''), 'UTF8'), 'sha256'), 'hex')
    into v_candidate_count, v_identity_set_digest
    from public.registry_model_inventory_candidates c
   where c.sync_job_id = p_sync_job_id and c.scan_fence = p_scan_fence
     and c.provider_id = v_completion.provider_id and c.source_manifest_id = p_source_manifest_id;

  if pg_catalog.jsonb_array_length(p_bundle->'routeCandidates') = 1 then
    if pg_catalog.jsonb_array_length(p_bundle->'expectedModelIdentities') <> 1
       or pg_catalog.jsonb_array_length(p_bundle->'inventoryCandidates') <> 1 then
      raise exception 'EXACT_MODEL_IMPORT_REQUIRES_ONE_IDENTITY' using errcode = 'P0001';
    end if;
    v_selected_model_id := p_bundle->'routeCandidates'->0->'deployment'->>'modelRequestId';
    if v_selected_model_id is null or v_selected_model_id = ''
       or p_bundle->'expectedModelIdentities'->0->>'providerModelId' is distinct from v_selected_model_id
       or p_bundle->'inventoryCandidates'->0->'candidate'->>'modelId' is distinct from v_selected_model_id then
      raise exception 'EXACT_MODEL_IMPORT_IDENTITY_MISMATCH' using errcode = 'P0001';
    end if;
    select c.* into v_selected_inventory_candidate
      from public.registry_model_inventory_candidates c
     where c.sync_job_id = p_sync_job_id and c.scan_fence = p_scan_fence
       and c.provider_id = v_completion.provider_id and c.source_manifest_id = p_source_manifest_id
       and c.model_id = v_selected_model_id
       and c.candidate_digest = p_bundle->'inventoryCandidates'->0->>'candidateDigest'
       and c.candidate = p_bundle->'inventoryCandidates'->0->'candidate';
    if not found then raise exception 'REGISTRY_PARTITION_INVENTORY_CANDIDATE_MISMATCH' using errcode = 'P0001'; end if;
    if v_selected_inventory_candidate.candidate->>'lifecycle' is distinct from 'active' then
      raise exception 'BYOK_SELECTED_MODEL_LIFECYCLE_NOT_ACTIVE' using errcode = 'P0001';
    end if;

    -- An exact owner-requested model replaces catalog-wide identity attestation.
    if not exists (
      select 1 from private.byok_route_approval_requests request
      join public.credential_handles handle
        on handle.workspace_id = request.workspace_id and handle.id = request.credential_handle_id
      join private.byok_credential_models account_model
        on account_model.workspace_id = handle.workspace_id
       and account_model.credential_handle_id = handle.id and account_model.model_id = request.model_id
      join public.registry_providers provider on provider.provider_key = request.provider_key
      where request.workspace_id = p_workspace_id and request.requester_id = p_actor_id
        and request.credential_epoch = handle.epoch and request.model_id = v_selected_model_id
        and provider.id = v_completion.provider_id and handle.owner_id = p_actor_id and handle.state = 'active'
        and handle.provider_verified_at >= clock_timestamp() - interval '7 days'
        and account_model.lifecycle in ('active','unknown')
        and account_model.observed_at >= clock_timestamp() - interval '7 days'
    ) then raise exception 'BYOK_EXACT_MODEL_OWNER_REQUEST_REQUIRED' using errcode = 'P0001'; end if;

    insert into public.provider_model_identities(id, provider_id, family_id, provider_model_id)
    values ((p_bundle->'expectedModelIdentities'->0->>'id')::uuid, v_completion.provider_id,
      nullif(p_bundle->'expectedModelIdentities'->0->>'familyId','')::uuid, v_selected_model_id)
    on conflict (provider_id, provider_model_id) do nothing;
    select identity.id into v_selected_identity_id from public.provider_model_identities identity
     where identity.provider_id = v_completion.provider_id and identity.provider_model_id = v_selected_model_id;
    if v_selected_identity_id is null
       or v_selected_identity_id <> (p_bundle->'expectedModelIdentities'->0->>'id')::uuid then
      raise exception 'REGISTRY_PARTITION_MODEL_IDENTITY_CONFLICT' using errcode = 'P0001';
    end if;
    insert into public.registry_model_identity_evidence(provider_id, model_identity_id, candidate_id,
      sync_job_id, scan_fence, observation_id, candidate_digest)
    select v_completion.provider_id, v_selected_identity_id, v_selected_inventory_candidate.id,
      p_sync_job_id, p_scan_fence, (evidence.value->>'observationId')::uuid,
      v_selected_inventory_candidate.candidate_digest
      from pg_catalog.jsonb_array_elements(v_selected_inventory_candidate.candidate->'evidence') as evidence(value)
    on conflict (candidate_id, observation_id) do nothing;
  elsif pg_catalog.jsonb_array_length(p_bundle->'routeCandidates') = 0 then
    select * into v_review from public.registry_model_identity_reviews r
     where r.sync_job_id = p_sync_job_id and r.scan_fence = p_scan_fence
       and r.provider_id = v_completion.provider_id and r.source_manifest_id = p_source_manifest_id
       and r.source_scope_digest = v_completion.source_scope_digest for share;
    if not found or v_review.candidate_count <> v_candidate_count
       or v_review.candidate_set_digest <> v_identity_set_digest
       or v_review.identity_count <> pg_catalog.jsonb_array_length(p_bundle->'expectedModelIdentities')
       or v_candidate_count <> pg_catalog.jsonb_array_length(p_bundle->'inventoryCandidates') then
      raise exception 'REGISTRY_PARTITION_WHOLE_SET_REVIEW_REQUIRED' using errcode = 'P0001';
    end if;
  else
    raise exception 'EXACT_MODEL_IMPORT_REQUIRES_ONE_ROUTE' using errcode = 'P0001';
  end if;  if exists (
    select 1 from jsonb_array_elements(p_bundle->'expectedModelIdentities') as items(item)
    where pg_catalog.jsonb_typeof(item) is distinct from 'object'
       or (item - array['schemaVersion','id','providerId','familyId','providerModelId']) <> '{}'::jsonb
       or item->>'schemaVersion' <> '1' or item->>'providerId' <> v_completion.provider_id::text
       or not exists (select 1 from public.provider_model_identities i
         join public.registry_model_identity_evidence e on e.provider_id = i.provider_id and e.model_identity_id = i.id
         join public.registry_model_inventory_candidates c on c.id = e.candidate_id
         where i.id = (item->>'id')::uuid and i.provider_id = v_completion.provider_id
           and i.provider_model_id = item->>'providerModelId'
           and i.family_id is not distinct from nullif(item->>'familyId','')::uuid
           and e.sync_job_id = p_sync_job_id and e.scan_fence = p_scan_fence
           and e.candidate_id = c.id and c.model_id = i.provider_model_id
           and c.sync_job_id = p_sync_job_id and c.scan_fence = p_scan_fence
           and c.provider_id = v_completion.provider_id and c.source_manifest_id = p_source_manifest_id)
  ) then raise exception 'REGISTRY_PARTITION_MODEL_IDENTITY_UNREVIEWED' using errcode = 'P0001'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_bundle->'inventoryCandidates') as items(item)
    where pg_catalog.jsonb_typeof(item) is distinct from 'object'
       or (item - array['modelIdentityId','candidateDigest','candidate']) <> '{}'::jsonb
       or not exists (select 1 from public.registry_model_inventory_candidates c
         join public.registry_model_identity_evidence e on e.candidate_id = c.id
         where c.sync_job_id = p_sync_job_id and c.scan_fence = p_scan_fence
           and c.provider_id = v_completion.provider_id and c.source_manifest_id = p_source_manifest_id
           and c.candidate_digest = item->>'candidateDigest'
           and c.model_id = item->'candidate'->>'modelId'
           and c.candidate = item->'candidate'
           and e.model_identity_id = (item->>'modelIdentityId')::uuid
           and e.sync_job_id = p_sync_job_id and e.scan_fence = p_scan_fence)
  ) then raise exception 'REGISTRY_PARTITION_INVENTORY_CANDIDATE_MISMATCH' using errcode = 'P0001'; end if;
  if (select count(distinct item->'candidate'->>'modelId') from jsonb_array_elements(p_bundle->'inventoryCandidates') as items(item))
       <> pg_catalog.jsonb_array_length(p_bundle->'inventoryCandidates')
     or (select count(distinct item->>'providerModelId') from jsonb_array_elements(p_bundle->'expectedModelIdentities') as items(item))
       <> pg_catalog.jsonb_array_length(p_bundle->'expectedModelIdentities') then
    raise exception 'REGISTRY_PARTITION_INPUT_SET_DUPLICATE' using errcode = 'P0001';
  end if;

  if exists (
    select 1 from jsonb_array_elements(p_bundle->'inventoryObservationIds') as items(item)
    where not exists (select 1 from public.registry_observations o
      join public.registry_staging_pages sp on sp.observation_id = o.id
      where o.id = (item #>> '{}')::uuid and o.provider_id = v_completion.provider_id
        and o.source_manifest_id = p_source_manifest_id and o.scope_digest = v_completion.source_scope_digest
        and o.source_type = 'inventory' and o.coverage_status = 'complete'
        and sp.sync_job_id = p_sync_job_id and sp.fence = p_scan_fence
        and sp.source_manifest_id = p_source_manifest_id and sp.response_digest = o.captured_payload_digest)
  ) then raise exception 'REGISTRY_PARTITION_INVENTORY_EVIDENCE_UNBOUND' using errcode = 'P0001'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_bundle->'observations') as items(item)
    where not exists (select 1 from public.registry_observations o
      where o.id = (item->>'id')::uuid and o.provider_id = v_completion.provider_id
        and o.scope_digest = v_completion.source_scope_digest and o.source_key = item->>'sourceId'
        and o.captured_payload_digest = item->>'capturedPayloadDigest'
        and o.source_type = item->>'sourceType' and o.verified_uri = item->>'verifiedUri'
        and o.fetched_at = (item->>'fetchedAtUtc')::timestamptz
        and o.effective_time_precision = item->'effectiveTime'->>'precision'
        and o.effective_from is not distinct from nullif(item->'effectiveTime'->>'fromUtc','')::timestamptz
        and o.effective_to is not distinct from nullif(item->'effectiveTime'->>'toUtc','')::timestamptz
        and o.effective_from_date is not distinct from nullif(item->'effectiveTime'->>'fromDate','')::date
        and o.effective_to_date is not distinct from nullif(item->'effectiveTime'->>'toDate','')::date
        and o.effective_time_source_text is not distinct from item->'effectiveTime'->>'sourceText'
        and o.parser_revision = item->>'parserRevision' and o.authority = item->>'authority'
        and o.coverage_status = item->>'coverageStatus'
        and o.coverage_digest is not distinct from item->>'coverageDigest'
        and o.private_capture_ref = item->>'privateCaptureRef'
        and exists (select 1 from public.registry_source_manifests m
          where m.id = o.source_manifest_id and m.provider_id=o.provider_id
            and m.source_key=o.source_key and m.coverage_scope_digest=o.scope_digest
            and m.approval_state='approved' and m.credential_role is null
            and m.id=any(v_completion.manifest_ids)))
  ) then raise exception 'REGISTRY_PARTITION_OBSERVATION_MISMATCH' using errcode = 'P0001'; end if;

  select * into v_existing_import from private.registry_provider_partition_candidate_imports i
   where i.workspace_id = p_workspace_id and i.provider_id = v_completion.provider_id
     and i.sync_job_id = p_sync_job_id and i.scan_fence = p_scan_fence
     and i.source_manifest_id = p_source_manifest_id and i.bundle_digest = p_bundle_digest for share;
  if found then
    return jsonb_build_object('schemaVersion',1,'status','already_imported','importId',v_existing_import.import_id,
      'providerId',v_completion.provider_id,'syncJobId',p_sync_job_id,'scanFence',p_scan_fence::text,
      'sourceManifestId',p_source_manifest_id,'sourceScopeDigest',v_completion.source_scope_digest,
      'expectedModelCount',pg_catalog.jsonb_array_length(p_bundle->'expectedModelIdentities'),
      'routeCandidateCount',pg_catalog.jsonb_array_length(p_bundle->'routeCandidates'),
      'observationCount',pg_catalog.jsonb_array_length(p_bundle->'observations'),
      'partitionId',v_existing_import.partition_id,'bundleDigest',p_bundle_digest,
      'routeAuthority','candidate_only_no_route_authority','published',false);
  end if;

  for v_observation in select value from jsonb_array_elements(p_bundle->'observations') as items(value) loop
    insert into public.registry_observations(id,provider_id,source_manifest_id,source_key,scope_digest,source_type,
      verified_uri,fetched_at,effective_time_precision,effective_from,effective_to,effective_from_date,
      effective_to_date,effective_time_source_text,captured_payload_digest,private_capture_ref,parser_revision,
      authority,coverage_status,coverage_digest,recorded_at)
    values((v_observation->>'id')::uuid,v_completion.provider_id,
      (select m.id from public.registry_source_manifests m where m.provider_id=v_completion.provider_id
        and m.source_key=v_observation->>'sourceId' and m.coverage_scope_digest=v_completion.source_scope_digest
        and m.approval_state='approved' and m.credential_role is null
        and m.id=any(v_completion.manifest_ids) order by m.revision desc limit 1),
      v_observation->>'sourceId',v_observation->>'scopeDigest',v_observation->>'sourceType',
      v_observation->>'verifiedUri',(v_observation->>'fetchedAtUtc')::timestamptz,
      v_observation->'effectiveTime'->>'precision',
      nullif(v_observation->'effectiveTime'->>'fromUtc','')::timestamptz,
      nullif(v_observation->'effectiveTime'->>'toUtc','')::timestamptz,
      nullif(v_observation->'effectiveTime'->>'fromDate','')::date,
      nullif(v_observation->'effectiveTime'->>'toDate','')::date,
      v_observation->'effectiveTime'->>'sourceText',v_observation->>'capturedPayloadDigest',
      v_observation->>'privateCaptureRef',v_observation->>'parserRevision',v_observation->>'authority',
      v_observation->>'coverageStatus',v_observation->>'coverageDigest',
      (v_observation->>'recordedAtUtc')::timestamptz)
    on conflict(id) do nothing;
    if not exists(select 1 from public.registry_observations o where o.id=(v_observation->>'id')::uuid
      and o.provider_id=v_completion.provider_id and o.captured_payload_digest=v_observation->>'capturedPayloadDigest'
      and o.verified_uri=v_observation->>'verifiedUri') then
      raise exception 'REGISTRY_PARTITION_OBSERVATION_CONFLICT' using errcode='P0001';
    end if;
  end loop;

  for v_route in select value from jsonb_array_elements(p_bundle->'routeCandidates') as items(value) loop
    v_deployment := v_route->'deployment';
    v_capability := v_route->'capability';
    v_tariff := v_route->'tariff';
    v_endpoint := v_route->'endpointConfig';
    v_deployment_id := (v_deployment->>'id')::uuid;
    v_capability_id := (v_capability->>'id')::uuid;
    v_tariff_id := (v_tariff->>'id')::uuid;
    select coalesce(candidate->>'displayName',candidate->>'modelId') into v_display_name
      from public.registry_model_inventory_candidates candidate
     where candidate.sync_job_id=p_sync_job_id and candidate.scan_fence=p_scan_fence
       and candidate.provider_id=v_completion.provider_id and candidate.source_manifest_id=p_source_manifest_id
       and candidate.model_id=v_deployment->>'modelRequestId' limit 1;
    if v_display_name is null then raise exception 'REGISTRY_PARTITION_MODEL_LABEL_MISSING' using errcode='P0001'; end if;
    if not exists(select 1 from public.policy_revisions policy
      where policy.id=(v_deployment->>'policyRevisionId')::uuid and policy.state='approved') then
      raise exception 'REGISTRY_PARTITION_POLICY_UNAVAILABLE' using errcode='P0001';
    end if;

    if v_endpoint->>'approvalState' is distinct from 'proposed' then
      raise exception 'REGISTRY_PARTITION_ENDPOINT_REVIEW_REQUIRED' using errcode='P0001';
    end if;
    insert into public.registry_endpoint_configs(config_key,provider_id,surface_id,endpoint_origin,endpoint_path,host,
      allowed_path_prefixes,route_policy_digest,config_digest,approval_state)
    values(v_endpoint->>'configKey',v_completion.provider_id,v_endpoint->>'surfaceId',v_endpoint->>'endpointOrigin',
      v_endpoint->>'endpointPath',v_endpoint->>'host',array(select jsonb_array_elements_text(v_endpoint->'allowedPathPrefixes')),
      v_endpoint->>'routePolicyDigest',v_endpoint->>'configDigest','proposed')
    on conflict(config_key) do nothing;
    if not exists(select 1 from public.registry_endpoint_configs e where e.config_key=v_endpoint->>'configKey'
      and e.provider_id=v_completion.provider_id and e.surface_id=v_endpoint->>'surfaceId'
      and e.config_digest=v_endpoint->>'configDigest' and e.endpoint_origin=v_endpoint->>'endpointOrigin') then
      raise exception 'REGISTRY_PARTITION_ENDPOINT_CONFIG_CONFLICT' using errcode='P0001';
    end if;

    v_observed_at := (v_deployment->>'observedAtUtc')::timestamptz;
    v_valid_until := (v_deployment->>'validUntilUtc')::timestamptz;
    v_effective_time := v_deployment->'effectiveTime';
    insert into public.registry_capability_revisions(id,deployment_revision_id,revision_digest,policy_revision_id,state,observed_at,valid_until)
    values(v_capability_id,v_deployment_id,v_capability->>'digest',(v_capability->>'policyRevisionId')::uuid,
      'candidate',(v_capability->>'observedAtUtc')::timestamptz,(v_capability->>'validUntilUtc')::timestamptz)
    on conflict(id) do nothing;

    insert into public.deployment_revisions(id,catalog_snapshot_id,provider_id,model_id,label,endpoint_origin,region,
      deployment_fingerprint,lifecycle_state,capability_digest,evidence,registry_provider_id,model_identity_id,surface_id,
      endpoint_config_key,upstream_route_id,effective_region_scope,revision_proof,capability_revision_id,policy_revision_id,
      natural_key_digest,observed_at,valid_until,effective_time_precision,effective_from,effective_to,
      effective_from_date,effective_to_date,effective_time_source_text)
    values(v_deployment_id,null,v_provider.provider_key,v_deployment->>'modelRequestId',v_display_name,
      v_endpoint->>'endpointOrigin',v_deployment->>'effectiveRegionScope',v_deployment->>'naturalKeyDigest','candidate',
      v_capability->>'digest',v_deployment,v_completion.provider_id,(v_deployment->>'modelIdentityId')::uuid,
      v_deployment->>'surfaceId',v_deployment->>'endpointConfigId',v_deployment->>'upstreamRouteId',
      v_deployment->>'effectiveRegionScope',v_deployment->'revisionProof',v_capability_id,
      (v_deployment->>'policyRevisionId')::uuid,v_deployment->>'naturalKeyDigest',v_observed_at,v_valid_until,
      v_effective_time->>'precision',nullif(v_effective_time->>'fromUtc','')::timestamptz,
      nullif(v_effective_time->>'toUtc','')::timestamptz,nullif(v_effective_time->>'fromDate','')::date,
      nullif(v_effective_time->>'toDate','')::date,v_effective_time->>'sourceText')
    on conflict(id) do nothing;
    if not exists(select 1 from public.deployment_revisions d where d.id=v_deployment_id
      and d.registry_provider_id=v_completion.provider_id and d.model_identity_id=(v_deployment->>'modelIdentityId')::uuid
      and d.capability_revision_id=v_capability_id and d.lifecycle_state='candidate'
      and d.catalog_snapshot_id is null and d.capability_digest=v_capability->>'digest') then
      raise exception 'REGISTRY_PARTITION_DEPLOYMENT_CONFLICT' using errcode='P0001';
    end if;
    if not exists(select 1 from public.registry_capability_revisions c where c.id=v_capability_id
      and c.deployment_revision_id=v_deployment_id and c.revision_digest=v_capability->>'digest'
      and c.state='candidate') then raise exception 'REGISTRY_PARTITION_CAPABILITY_CONFLICT' using errcode='P0001'; end if;

    for v_assertion in select value from jsonb_array_elements(v_capability->'assertions') as items(value) loop
      v_assertion_value := case when v_assertion->>'status'='supported' then v_assertion->'value' else null end;
      insert into public.registry_capability_assertions(capability_revision_id,capability_key,status,value,tested_at,valid_until)
      values(v_capability_id,v_assertion->>'capabilityId',v_assertion->>'status',v_assertion_value,
        nullif(v_assertion->>'testedAtUtc','')::timestamptz,nullif(v_assertion->>'validUntilUtc','')::timestamptz)
      on conflict(capability_revision_id,capability_key) do nothing;
      insert into public.registry_capability_evidence(capability_revision_id,capability_key,observation_id)
      select v_capability_id,v_assertion->>'capabilityId',(evidence.value #>> '{}')::uuid
        from jsonb_array_elements(v_assertion->'evidenceObservationIds') as evidence(value)
      on conflict do nothing;
    end loop;

    insert into public.registry_capability_revision_observations(capability_revision_id,observation_id)
    select v_capability_id,(value #>> '{}')::uuid
      from jsonb_array_elements(v_capability->'sourceObservationIds')
    on conflict do nothing;
    insert into public.registry_deployment_observations(deployment_revision_id,observation_id,relation_kind)
    select v_deployment_id,(value #>> '{}')::uuid,
      case when v_deployment->'revisionProof'->>'kind'='versioned_identity'
        and value #>> '{}' in (select jsonb_array_elements_text(v_deployment->'revisionProof'->'evidenceObservationIds'))
        then 'identity' else 'route' end
      from jsonb_array_elements(v_deployment->'sourceObservationIds')
    on conflict do nothing;

    select case when count(distinct rate->>'currency')=1 then min(rate->>'currency') else 'XXX' end into v_currency
      from jsonb_array_elements(v_tariff->'rates') as rates(rate);
    select o.verified_uri into v_source_uri from public.registry_observations o
      where o.id=(v_tariff->'sourceObservationIds'->>0)::uuid;
    v_observed_at := (v_tariff->>'observedAtUtc')::timestamptz;
    v_valid_until := (v_tariff->>'validUntilUtc')::timestamptz;
    v_effective_time := v_tariff->'effectiveTime';
    insert into public.tariff_revisions(id,deployment_revision_id,revision,currency,source_uri,observed_at,expires_at,
      billing_route_digest,region_scope,sku,account_cohort,certainty,tariff_state,revision_digest,charge_rules_digest,
      effective_time_precision,effective_from,effective_to,effective_from_date,effective_to_date,effective_time_source_text)
    values(v_tariff_id,v_deployment_id,left(v_tariff->>'digest',32),v_currency,v_source_uri,v_observed_at,v_valid_until,
      v_tariff->>'billingRouteDigest',v_tariff->>'regionScope',v_tariff->>'sku',v_tariff->>'accountCohort',
      v_tariff->>'certainty','candidate',v_tariff->>'digest',v_tariff->>'chargeRulesDigest',
      v_effective_time->>'precision',nullif(v_effective_time->>'fromUtc','')::timestamptz,
      nullif(v_effective_time->>'toUtc','')::timestamptz,nullif(v_effective_time->>'fromDate','')::date,
      nullif(v_effective_time->>'toDate','')::date,v_effective_time->>'sourceText')
    on conflict(id) do nothing;
    if not exists(select 1 from public.tariff_revisions t where t.id=v_tariff_id
      and t.deployment_revision_id=v_deployment_id and t.revision_digest=v_tariff->>'digest'
      and t.tariff_state='candidate' and t.charge_rules_digest=v_tariff->>'chargeRulesDigest') then
      raise exception 'REGISTRY_PARTITION_TARIFF_CONFLICT' using errcode='P0001';
    end if;
    insert into public.registry_tariff_observations(tariff_revision_id,observation_id)
    select v_tariff_id,(value #>> '{}')::uuid from jsonb_array_elements(v_tariff->'sourceObservationIds')
    on conflict do nothing;
    v_charge_rules := v_route->'chargeRules' - 'digest';
    v_charge_rules_canonical_text := p_charge_rules_canonical->>v_tariff_id::text;
    if v_charge_rules_canonical_text is null
       or pg_catalog.convert_from(pg_catalog.convert_to(v_charge_rules_canonical_text,'UTF8'),'UTF8')::jsonb is distinct from v_charge_rules
       or pg_catalog.encode(extensions.digest(pg_catalog.convert_to(v_charge_rules_canonical_text,'UTF8'),'sha256'),'hex')
          is distinct from v_route->'chargeRules'->>'digest'
       or not private.valid_tariff_charge_rules_body_v1(v_charge_rules) then
      raise exception 'REGISTRY_PARTITION_CHARGE_RULES_INVALID' using errcode='P0001';
    end if;
    insert into public.registry_tariff_charge_rule_sets(tariff_revision_id,digest,rules_body,canonical_body)
    values(v_tariff_id,v_route->'chargeRules'->>'digest',v_charge_rules,
      pg_catalog.convert_to(v_charge_rules_canonical_text,'UTF8'))
    on conflict(tariff_revision_id) do nothing;
    if not exists(select 1 from public.registry_tariff_charge_rule_sets s where s.tariff_revision_id=v_tariff_id
      and s.digest=v_route->'chargeRules'->>'digest' and s.rules_body=v_charge_rules) then
      raise exception 'REGISTRY_PARTITION_CHARGE_RULES_CONFLICT' using errcode='P0001';
    end if;
    for v_rate in select value from jsonb_array_elements(v_tariff->'rates') as items(value) loop
      v_line_key := pg_catalog.encode(extensions.digest(pg_catalog.convert_to(
        v_rate->>'sku' || ':' || v_rate->>'usageUnit' || ':' || v_rate->>'currency','UTF8'),'sha256'),'hex');
      insert into public.registry_tariff_rate_lines(tariff_revision_id,line_key,usage_unit,currency,
        lower_micros_numerator,upper_micros_numerator,unit_denominator,evidence_observation_id)
      values(v_tariff_id,v_line_key,v_rate->>'usageUnit',v_rate->>'currency',
        (v_rate->>'lowerMicrosNumerator')::numeric,(v_rate->>'upperMicrosNumerator')::numeric,
        (v_rate->>'unitDenominator')::numeric,(v_rate->>'evidenceObservationId')::uuid)
      on conflict(tariff_revision_id,line_key) do nothing;
    end loop;
  end loop;

  v_route_count := pg_catalog.jsonb_array_length(p_bundle->'routeCandidates');
  v_expected_count := pg_catalog.jsonb_array_length(p_bundle->'expectedModelIdentities');
  v_observation_count := pg_catalog.jsonb_array_length(p_bundle->'observations');
  v_digest := p_bundle_digest;
  insert into public.registry_provider_partitions(provider_id,scope_digest,partition_digest,completeness,completed_at)
  values(v_completion.provider_id,v_completion.source_scope_digest,v_digest,'complete',clock_timestamp())
  on conflict(provider_id,scope_digest,partition_digest) do nothing;
  select id into v_partition_id from public.registry_provider_partitions p
   where p.provider_id=v_completion.provider_id and p.scope_digest=v_completion.source_scope_digest
     and p.partition_digest=v_digest and p.completeness='complete';
  if v_partition_id is null then raise exception 'REGISTRY_PARTITION_CREATE_FAILED' using errcode='P0001'; end if;
  for v_route in select value from jsonb_array_elements(p_bundle->'routeCandidates') as items(value) loop
    insert into public.registry_partition_deployments(partition_id,deployment_revision_id,capability_revision_id,
      tariff_revision_id,selection_state,exclusion_code)
    values(v_partition_id,(v_route->'deployment'->>'id')::uuid,(v_route->'capability'->>'id')::uuid,
      (v_route->'tariff'->>'id')::uuid,'candidate','OWNER_ROUTE_REVIEW_REQUIRED')
    on conflict(partition_id,deployment_revision_id) do nothing;
  end loop;
  insert into public.registry_partition_observations(partition_id,observation_id)
  select v_partition_id,(value->>'id')::uuid from jsonb_array_elements(p_bundle->'observations')
  on conflict do nothing;
  insert into private.registry_provider_partition_candidate_imports(workspace_id,actor_id,provider_id,
    sync_job_id,scan_fence,source_manifest_id,source_scope_digest,bundle_digest,partition_id,reason_code)
  values(p_workspace_id,p_actor_id,v_completion.provider_id,p_sync_job_id,p_scan_fence,p_source_manifest_id,
    v_completion.source_scope_digest,p_bundle_digest,v_partition_id,p_reason_code)
  returning import_id into v_import_id;
  return jsonb_build_object('schemaVersion',1,'status','imported','importId',v_import_id,
    'providerId',v_completion.provider_id,'syncJobId',p_sync_job_id,'scanFence',p_scan_fence::text,
    'sourceManifestId',p_source_manifest_id,'sourceScopeDigest',v_completion.source_scope_digest,
    'expectedModelCount',v_expected_count,'routeCandidateCount',v_route_count,'observationCount',v_observation_count,
    'partitionId',v_partition_id,'bundleDigest',p_bundle_digest,
    'routeAuthority','candidate_only_no_route_authority','published',false);
end
$$;
alter function private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)
  owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner, noitra_registry_publisher;
grant execute on function private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)
  to noitra_registry_operator;
reset role;
commit;
