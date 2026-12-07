-- Return a bounded, lease-fenced source projection for one selected plan
-- candidate. The worker derives route options from these records; this RPC does
-- not accept caller-built route options, allocate funds, or authorize dispatch.

begin;
set local role noitra_rpc_owner;

-- Add authoritative snapshot times to the existing pinned-profile projection.
-- Routing contracts use these exact times; they are not derived from caller data.
create or replace function private.read_pinned_route_policy_profile(p_quote_pins jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_policy_revision_id uuid;
  v_catalog_snapshot_id uuid;
  v_cost_model_revision_id uuid;
  v_count integer;
  v_result jsonb;
begin
  if jsonb_typeof(p_quote_pins) is distinct from 'object'
     or coalesce(p_quote_pins->>'routingPolicyRevisionId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(p_quote_pins->>'catalogSnapshotId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(p_quote_pins->>'costModelRevisionId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'ROUTE_ADMISSION_PINS_REQUIRED' using errcode = 'P0001';
  end if;

  v_policy_revision_id := (p_quote_pins->>'routingPolicyRevisionId')::uuid;
  v_catalog_snapshot_id := (p_quote_pins->>'catalogSnapshotId')::uuid;
  v_cost_model_revision_id := (p_quote_pins->>'costModelRevisionId')::uuid;

  select count(*)::integer into v_count
    from (
      select distinct profile.policy_revision_id, profile.catalog_snapshot_id
        from public.routing_policy_profiles profile
        join public.policy_revisions policy on policy.id = profile.policy_revision_id
        join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
        join public.routing_cost_model_revisions cost_model
          on cost_model.cost_model_revision_id = profile.cost_model_revision_id
         and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
         and cost_model.revision = profile.cost_model_revision
       where profile.policy_revision_id = v_policy_revision_id
         and profile.catalog_snapshot_id = v_catalog_snapshot_id
         and profile.cost_model_revision_id = v_cost_model_revision_id
         and catalog.policy_revision_id = policy.id
         and profile.route_policy->>'revision' = policy.revision
         and policy.state = 'approved'
         and catalog.published_at <= clock_timestamp()
         and catalog.expires_at > clock_timestamp()
         and cost_model.approval_state = 'approved'
         and private.valid_route_cost_model_v1(cost_model.cost_model)
    ) active_profiles;

  if v_count <> 1 then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'policyRevisionId', policy.id,
    'policyRevision', policy.revision,
    'dataPolicyDigest', policy.digest,
    'catalogSnapshotId', catalog.id,
    'catalogDigest', catalog.source_digest,
    'catalogPublishedAtUtc', catalog.published_at,
    'catalogExpiresAtUtc', catalog.expires_at,
    'routePolicy', profile.route_policy,
    'routePolicyDigest', profile.route_policy_digest,
    'canonicalRoutePolicyBase64', encode(profile.canonical_route_policy, 'base64'),
    'costModelRevisionId', cost_model.cost_model_revision_id,
    'costModelRevision', cost_model.revision,
    'costModelDigest', cost_model.digest,
    'costModel', cost_model.cost_model,
    'canonicalCostModelBase64', encode(cost_model.canonical_body, 'base64')
  ) into v_result
    from public.routing_policy_profiles profile
    join public.policy_revisions policy on policy.id = profile.policy_revision_id
    join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
    join public.routing_cost_model_revisions cost_model
      on cost_model.cost_model_revision_id = profile.cost_model_revision_id
     and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
     and cost_model.revision = profile.cost_model_revision
   where profile.policy_revision_id = v_policy_revision_id
     and profile.catalog_snapshot_id = v_catalog_snapshot_id
     and profile.cost_model_revision_id = v_cost_model_revision_id
     and catalog.policy_revision_id = policy.id
     and profile.route_policy->>'revision' = policy.revision
     and policy.state = 'approved'
     and catalog.published_at <= clock_timestamp()
     and catalog.expires_at > clock_timestamp()
     and cost_model.approval_state = 'approved'
     and private.valid_route_cost_model_v1(cost_model.cost_model)
   order by catalog.id
   limit 1;

  if v_result is null then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

create function private.read_routing_catalog_sources(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_fence bigint,
  p_candidate_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := statement_timestamp();
  v_job private.routing_jobs%rowtype;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_quote public.quotes%rowtype;
  v_candidate private.plan_candidates%rowtype;
  v_profile jsonb;
  v_authority jsonb;
  v_pins jsonb;
  v_baseline jsonb;
  v_byok_source jsonb;
  v_byok_pin jsonb;
  v_binding_id uuid;
  v_operation text;
  v_snapshot jsonb;
  v_routes jsonb;
  v_result jsonb;
  v_route_count bigint;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_fence is null or p_fence < 1 or p_candidate_id is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job
    from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= v_now then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select r.* into v_run
    from public.runs r
    join public.quotes q on q.workspace_id = r.workspace_id and q.id = r.quote_id
      and q.consumed_run_id = r.id
   where r.workspace_id = p_workspace_id and r.id = v_job.run_id
     and r.status in ('queued', 'running')
   for share of r, q;
  if not found then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;

  select l.* into v_lane
    from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id
     and l.id = v_job.lane_id and l.status in ('queued', 'running')
   for share;
  if not found then raise exception 'LANE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select q.* into v_quote
    from public.quotes q
   where q.workspace_id = p_workspace_id and q.id = v_run.quote_id
     and q.consumed_run_id = v_run.id
   for share;
  if not found then raise exception 'QUOTE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select c.* into v_candidate
    from private.plan_candidates c
    join private.plan_decisions d on d.workspace_id = c.workspace_id and d.decision_id = c.decision_id
   where c.workspace_id = p_workspace_id and c.candidate_id = p_candidate_id
     and c.decision_id = v_job.plan_decision_id and c.run_id = v_job.run_id
     and c.lane_id = v_job.lane_id and c.stage_generation = v_job.stage_generation
     and d.is_winner and d.status in ('prepared', 'partial')
   for share of c, d;
  if not found then raise exception 'ROUTE_CANDIDATE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select private.read_pinned_route_policy_profile(v_quote.pins) into v_profile;
  if v_profile is null
     or v_profile->>'catalogSnapshotId' is distinct from v_quote.pins->>'catalogSnapshotId'
     or v_profile->>'catalogDigest' is null
     or v_profile->>'policyRevisionId' is distinct from v_quote.pins->>'routingPolicyRevisionId' then
    raise exception 'ROUTE_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select private.read_routing_quote_authority(p_worker, p_workspace_id, p_routing_job_id, p_fence)
    into v_authority;
  v_pins := v_authority#>'{pins,routeAdmissionPins}';
  if v_authority->>'workspaceId' is distinct from p_workspace_id::text
     or v_authority->>'ownerId' is distinct from v_run.user_id::text
     or v_authority->>'mode' is distinct from v_run.kind
     or v_pins->>'catalogSnapshotId' is distinct from v_profile->>'catalogSnapshotId'
     or v_pins->>'routingPolicyRevisionId' is distinct from v_profile->>'policyRevisionId'
     or v_pins->>'costModelRevisionId' is distinct from v_profile->>'costModelRevisionId' then
    raise exception 'ROUTE_AUTHORITY_PIN_MISMATCH' using errcode = 'P0001';
  end if;

  if v_run.kind = 'war_soul' and v_lane.kind = 'soul' then
    v_baseline := v_pins->'baseline';
    if v_baseline is null or jsonb_typeof(v_baseline) is distinct from 'object'
       or jsonb_array_length(coalesce(v_authority#>'{pins,routeAuthoritySource,byokSources}', '[]'::jsonb)) <> 1 then
      raise exception 'BYOK_BASELINE_UNAVAILABLE' using errcode = 'P0001';
    end if;
    v_byok_pin := v_authority#>'{pins,routeAuthoritySource,byokSources,0}';
    v_binding_id := (v_byok_pin->>'bindingId')::uuid;
    v_operation := v_byok_pin->>'operation';
    v_byok_source := private.read_byok_route_authority_source(
      v_run.user_id, p_workspace_id, v_binding_id, v_operation);
    if v_byok_source#>>'{routeBinding,deploymentRevisionId}' is distinct from v_baseline->>'deploymentRevisionId'
       or v_byok_source#>>'{routeBinding,configDigest}' is distinct from v_baseline->>'configDigest'
       or v_byok_source#>>'{entitlement,id}' is distinct from v_baseline->>'credentialEntitlementId'
       or v_byok_source#>>'{entitlement,evidenceDigest}' is distinct from v_baseline->>'entitlementEvidenceDigest' then
      raise exception 'BYOK_BASELINE_PIN_MISMATCH' using errcode = 'P0001';
    end if;
  end if;

  select jsonb_build_object(
    'schemaVersion', 1,
    'id', c.id,
    'snapshotDigest', c.source_digest,
    'publishedAtUtc', c.published_at,
    'expiresAtUtc', c.expires_at,
    'providerPartitions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'providerId', sp.provider_id,
        'partitionId', sp.partition_id,
        'partitionDigest', sp.partition_digest,
        'sourceScopeDigest', partition.scope_digest
      ) order by sp.provider_id)
      from public.catalog_snapshot_partitions sp
      join public.registry_provider_partitions partition
        on partition.provider_id = sp.provider_id and partition.id = sp.partition_id
       and partition.partition_digest = sp.partition_digest
      where sp.catalog_snapshot_id = c.id
    ), '[]'::jsonb),
    'policyRevisionId', c.policy_revision_id,
    'publicationSequence', c.publication_sequence::text
  ) into v_snapshot
  from public.catalog_snapshots c
  where c.id = (v_profile->>'catalogSnapshotId')::uuid
    and c.source_digest = v_profile->>'catalogDigest'
    and c.policy_revision_id = (v_profile->>'policyRevisionId')::uuid
    and c.published_at <= v_now and c.expires_at > v_now;
  if v_snapshot is null then raise exception 'ROUTE_CATALOG_SNAPSHOT_UNAVAILABLE' using errcode = 'P0001'; end if;

  select count(*) into v_route_count
    from public.catalog_snapshot_partitions sp
    join public.registry_partition_deployments pd on pd.partition_id = sp.partition_id
    join public.deployment_revisions d on d.id = pd.deployment_revision_id
   where sp.catalog_snapshot_id = (v_profile->>'catalogSnapshotId')::uuid
     and ((v_run.kind = 'war_soul' and v_lane.kind = 'soul'
          and d.id = (v_baseline->>'deploymentRevisionId')::uuid)
       or (not (v_run.kind = 'war_soul' and v_lane.kind = 'soul')
          and d.id = any(array(
            select jsonb_array_elements_text(v_pins->'managedPoolDeploymentIds')::uuid))));
  if v_route_count > 1024 then raise exception 'ROUTE_CATALOG_SOURCE_TOO_LARGE' using errcode = 'P0001'; end if;

  select coalesce(jsonb_agg(route.source order by route.deployment_id), '[]'::jsonb)
    into v_routes
    from (
      select d.id as deployment_id, jsonb_build_object(
        'deployment', jsonb_build_object(
          'schemaVersion', 1,
          'id', d.id,
          'providerId', d.registry_provider_id,
          'modelIdentityId', d.model_identity_id,
          'modelRequestId', model_identity.provider_model_id,
          'surfaceId', d.surface_id,
          'endpointConfigId', d.endpoint_config_key,
          'upstreamRouteId', d.upstream_route_id,
          'effectiveRegionScope', d.effective_region_scope,
          'revisionProof', d.revision_proof,
          'capabilityRevisionId', d.capability_revision_id,
          'policyRevisionId', d.policy_revision_id,
          'sourceObservationIds', coalesce((
            select jsonb_agg(distinct observation_id order by observation_id)
              from public.registry_deployment_observations
             where deployment_revision_id = d.id
          ), '[]'::jsonb),
          'naturalKeyDigest', d.natural_key_digest,
          'lifecycleState', d.lifecycle_state,
          'observedAtUtc', d.observed_at,
          'validUntilUtc', d.valid_until,
          'effectiveTime', case d.effective_time_precision
            when 'instant' then jsonb_build_object('precision','instant','fromUtc',d.effective_from,'toUtc',d.effective_to)
            when 'day' then jsonb_build_object('precision','day','fromDate',d.effective_from_date,'toDate',d.effective_to_date)
            else jsonb_build_object('precision','unknown','sourceText',d.effective_time_source_text) end
        ),
        'endpointConfig', jsonb_build_object(
          'schemaVersion', 1, 'configKey', endpoint.config_key, 'providerId', endpoint.provider_id,
          'surfaceId', endpoint.surface_id, 'endpointOrigin', endpoint.endpoint_origin, 'host', endpoint.host,
          'allowedPathPrefixes', to_jsonb(endpoint.allowed_path_prefixes), 'routePolicyDigest', endpoint.route_policy_digest,
          'approvalState', endpoint.approval_state, 'configDigest', endpoint.config_digest
        ),
        'capabilityRevision', jsonb_build_object(
          'schemaVersion', 1, 'id', capability.id, 'deploymentRevisionId', capability.deployment_revision_id,
          'state', capability.state,
          'assertions', coalesce((
            select jsonb_agg(jsonb_build_object(
              'capabilityId', assertion.capability_key, 'status', assertion.status, 'value', assertion.value,
              'evidenceObservationIds', evidence.ids, 'testedAtUtc', assertion.tested_at, 'validUntilUtc', assertion.valid_until
            ) order by assertion.capability_key)
            from public.registry_capability_assertions assertion
            cross join lateral (
              select coalesce(jsonb_agg(ce.observation_id order by ce.observation_id), '[]'::jsonb) as ids
                from public.registry_capability_evidence ce
               where ce.capability_revision_id = assertion.capability_revision_id
                 and ce.capability_key = assertion.capability_key
            ) evidence
            where assertion.capability_revision_id = capability.id
              and jsonb_array_length(evidence.ids) > 0
          ), '[]'::jsonb),
          'policyRevisionId', capability.policy_revision_id,
          'sourceObservationIds', coalesce((
            select jsonb_agg(observation_id order by observation_id)
              from public.registry_capability_revision_observations
             where capability_revision_id = capability.id
          ), '[]'::jsonb),
          'observedAtUtc', capability.observed_at, 'validUntilUtc', capability.valid_until,
          'digest', capability.revision_digest
        ),
        'tariffRevision', jsonb_build_object(
          'schemaVersion', 1, 'id', tariff.id, 'deploymentRevisionId', tariff.deployment_revision_id,
          'billingRouteDigest', tariff.billing_route_digest, 'regionScope', tariff.region_scope,
          'sku', tariff.sku, 'accountCohort', tariff.account_cohort,
          'state', tariff.tariff_state, 'certainty', tariff.certainty,
          'rates', coalesce((
            select jsonb_agg(jsonb_build_object(
              'sku', tariff.sku, 'usageUnit', rate.usage_unit, 'currency', rate.currency,
              'lowerMicrosNumerator', rate.lower_micros_numerator::text,
              'upperMicrosNumerator', rate.upper_micros_numerator::text,
              'unitDenominator', rate.unit_denominator::text, 'evidenceObservationId', rate.evidence_observation_id
            ) order by rate.line_key)
            from public.registry_tariff_rate_lines rate
            where rate.tariff_revision_id = tariff.id
          ), '[]'::jsonb),
          'effectiveTime', case tariff.effective_time_precision
            when 'instant' then jsonb_build_object('precision','instant','fromUtc',tariff.effective_from,'toUtc',tariff.effective_to)
            when 'day' then jsonb_build_object('precision','day','fromDate',tariff.effective_from_date,'toDate',tariff.effective_to_date)
            else jsonb_build_object('precision','unknown','sourceText',tariff.effective_time_source_text) end,
          'observedAtUtc', tariff.observed_at, 'validUntilUtc', tariff.expires_at,
          'sourceObservationIds', coalesce((
            select jsonb_agg(observation_id order by observation_id)
              from public.registry_tariff_observations where tariff_revision_id = tariff.id
          ), '[]'::jsonb),
          'chargeRulesDigest', tariff.charge_rules_digest, 'digest', tariff.revision_digest
        ),
        'chargeRules', coalesce((
          select rules.rules_body || jsonb_build_object('digest', rules.digest)
            from public.registry_tariff_charge_rule_sets rules
           where rules.tariff_revision_id = tariff.id and rules.digest = tariff.charge_rules_digest
        ), 'null'::jsonb),
        'control', jsonb_build_object('deploymentRevisionId', control.deployment_revision_id,
          'enabled', control.enabled, 'epoch', control.epoch),
        'health', case when health.deployment_revision_id is null then null else jsonb_build_object(
          'deploymentRevisionId', health.deployment_revision_id, 'state', health.state,
          'reasonCode', health.reason_code, 'observedAtUtc', health.observed_at, 'validUntilUtc', health.valid_until) end,
        'partition', jsonb_build_object('providerId', partition.provider_id, 'partitionId', partition.id,
          'partitionDigest', snapshot_partition.partition_digest,
          'selectionState', pd.selection_state, 'exclusionCode', pd.exclusion_code),
        'managedGrants', coalesce((
          select jsonb_agg(jsonb_build_object(
            'schemaVersion', 1, 'workspaceId', grant_row.workspace_id, 'capturedAtUtc', v_now,
            'grant', jsonb_build_object('grantId', grant_row.grant_key,
              'deploymentRevisionId', grant_row.deployment_revision_id, 'grantEpoch', grant_row.epoch::text,
              'payerRef', grant_row.payer_ref, 'policyRevisionId', grant_row.policy_revision_id,
              'mode', grant_row.mode, 'regionScope', grant_row.region_scope,
              'allowedOperations', to_jsonb(grant_row.allowed_operations),
              'allowedDataClasses', to_jsonb(grant_row.allowed_data_classes),
              'validFromUtc', grant_row.valid_from, 'validUntilUtc', grant_row.valid_until),
            'latestEpoch', grant_row.epoch::text, 'latestState', grant_row.state,
            'latestEventAction', grant_event.action
          ) order by grant_row.grant_key)
          from jsonb_array_elements(v_pins->'managedPoolGrantPins') as pin(value)
          join public.registry_managed_pool_grants grant_row
            on grant_row.grant_key = (pin.value->>'grantId')::uuid
           and grant_row.epoch = (pin.value->>'grantEpoch')::bigint
           and grant_row.workspace_id = p_workspace_id
           and grant_row.deployment_revision_id = d.id
           and grant_row.state = 'active' and grant_row.valid_from <= v_now and grant_row.valid_until > v_now
           and grant_row.payer_ref = pin.value->>'payerRef'
           and grant_row.policy_revision_id = (v_profile->>'policyRevisionId')::uuid
           and grant_row.mode = v_run.kind
           and grant_row.region_scope = pin.value->>'regionScope'
           and to_jsonb(grant_row.allowed_operations) = pin.value->'allowedOperations'
           and to_jsonb(grant_row.allowed_data_classes) = pin.value->'allowedDataClasses'
          join public.registry_managed_pool_grant_events grant_event
            on grant_event.grant_key = grant_row.grant_key and grant_event.epoch = grant_row.epoch
           and grant_event.action = 'issued'
          where pin.value->>'deploymentRevisionId' = d.id::text
            and not exists (select 1 from public.registry_managed_pool_grants newer
              where newer.grant_key = grant_row.grant_key and newer.epoch > grant_row.epoch)
        ), '[]'::jsonb),
        'byokBindings', case when v_byok_source is not null
          and v_byok_source#>>'{routeBinding,deploymentRevisionId}' = d.id::text then jsonb_build_array(
            jsonb_build_object('schemaVersion',1, 'id',v_byok_source->>'bindingId',
              'deploymentRevisionId',v_byok_source#>>'{routeBinding,deploymentRevisionId}',
              'endpointConfigId',v_byok_source#>>'{routeBinding,endpointConfigId}',
              'upstreamRouteId',v_byok_source#>>'{routeBinding,upstreamRouteId}',
              'effectiveRegionScope',v_byok_source#>>'{routeBinding,effectiveRegionScope}',
              'payerRef',v_byok_source#>>'{routeBinding,payerRef}',
              'tariffRevisionId',v_byok_source#>>'{routeBinding,tariffRevisionId}',
              'credentialHandleId',v_byok_source#>>'{routeBinding,credentialHandleId}',
              'credentialEpoch',v_byok_source#>>'{routeBinding,credentialEpoch}',
              'configDigest',v_byok_source#>>'{routeBinding,configDigest}',
              'policyRevisionId',v_byok_source#>>'{routeBinding,policyRevisionId}',
              'dataPolicyDigest',v_byok_source#>>'{routeBinding,dataPolicyDigest}'))
          else '[]'::jsonb end,
        'byokEntitlements', case when v_byok_source is not null
          and v_byok_source#>>'{routeBinding,deploymentRevisionId}' = d.id::text then
          jsonb_build_array(v_byok_source->'entitlement') else '[]'::jsonb end,
        'byokCredentialPermissions', case when v_byok_source is not null
          and v_byok_source#>>'{routeBinding,deploymentRevisionId}' = d.id::text then
          jsonb_build_array(private.read_byok_credential_data_permissions(
            p_workspace_id,
            (v_byok_source#>>'{routeBinding,credentialHandleId}')::uuid,
            (v_byok_source#>>'{routeBinding,credentialEpoch}')::bigint))
          else '[]'::jsonb end,
        'qualifications', coalesce((
          select jsonb_agg(qualification.qualification || jsonb_build_object('digest', qualification.digest)
            order by qualification.task_stratum_digest, qualification.verifier_revision, qualification.study_digest)
            from public.route_quality_qualifications qualification
           where qualification.deployment_revision_id = d.id
             and qualification.recipe_revision = v_candidate.recipe_revision
             and qualification.catalog_revision_id = v_candidate.catalog_revision_id
             and qualification.recipe_revision_id = v_candidate.recipe_revision_id
             and qualification.evaluated_at <= v_now and qualification.valid_until > v_now
             and qualification.revocation_epoch = (v_profile#>>'{routePolicy,currentRevocationEpoch}')::bigint
        ), '[]'::jsonb)
      ) as source
      from public.catalog_snapshot_partitions snapshot_partition
      join public.registry_provider_partitions partition
        on partition.id = snapshot_partition.partition_id and partition.provider_id = snapshot_partition.provider_id
       and partition.partition_digest = snapshot_partition.partition_digest and partition.completeness = 'complete'
      join public.registry_partition_deployments pd on pd.partition_id = partition.id
      join public.deployment_revisions d on d.id = pd.deployment_revision_id
      join public.provider_model_identities model_identity
        on model_identity.provider_id = d.registry_provider_id and model_identity.id = d.model_identity_id
       and model_identity.provider_model_id = d.model_id
      join public.registry_endpoint_configs endpoint
        on endpoint.provider_id = d.registry_provider_id and endpoint.config_key = d.endpoint_config_key
       and endpoint.surface_id = d.surface_id
      join public.registry_capability_revisions capability
        on capability.id = pd.capability_revision_id and capability.deployment_revision_id = d.id
      join public.tariff_revisions tariff
        on tariff.id = pd.tariff_revision_id and tariff.deployment_revision_id = d.id
      join public.route_controls control on control.deployment_revision_id = d.id
       and control.epoch <= 9007199254740991
      left join public.registry_route_health health on health.deployment_revision_id = d.id
      where snapshot_partition.catalog_snapshot_id = (v_profile->>'catalogSnapshotId')::uuid
        and ((v_run.kind = 'war_soul' and v_lane.kind = 'soul'
              and d.id = (v_baseline->>'deploymentRevisionId')::uuid)
          or (not (v_run.kind = 'war_soul' and v_lane.kind = 'soul')
              and d.id = any(array(select jsonb_array_elements_text(v_pins->'managedPoolDeploymentIds')::uuid)))
        )
    ) route;

  v_result := jsonb_build_object(
    'schemaVersion', 1,
    'workerId', p_worker,
    'workspaceId', p_workspace_id,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'routingJobId', v_job.routing_job_id,
    'stageGeneration', v_job.stage_generation,
    'fence', v_job.fence::text,
    'leaseUntilUtc', v_job.lease_until,
    'candidateId', v_candidate.candidate_id,
    'candidateDigest', v_candidate.candidate_digest,
    'capturedAtUtc', v_now,
    'catalogSnapshot', v_snapshot,
    'routes', v_routes
  );
  if octet_length(convert_to(v_result::text, 'UTF8')) > 1048576 then
    raise exception 'ROUTE_CATALOG_SOURCE_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

alter function private.read_routing_catalog_sources(uuid,uuid,uuid,bigint,uuid)
  owner to noitra_rpc_owner;
revoke all on function private.read_routing_catalog_sources(uuid,uuid,uuid,bigint,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_routing_catalog_sources(uuid,uuid,uuid,bigint,uuid)
  to noitra_worker;

reset role;
commit;
