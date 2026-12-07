begin;
set local role noitra_rpc_owner;

-- Read only the exact quote-pinned Work BYOK deployment and revalidate its authority at routing and provider-send time.
create or replace function private.read_routing_catalog_sources(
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
  elsif v_run.kind = 'work' and v_lane.kind = 'noitra'
    and v_pins#>>'{workRouteSelection,kind}' = 'byok_model' then
    v_baseline := v_pins->'baseline';
    if v_baseline is null or jsonb_typeof(v_baseline) is distinct from 'object'
       or jsonb_array_length(coalesce(v_authority#>'{pins,routeAuthoritySource,byokSources}', '[]'::jsonb)) <> 1 then
      raise exception 'WORK_BYOK_ROUTE_UNAVAILABLE' using errcode = 'P0001';
    end if;
    v_byok_pin := v_authority#>'{pins,routeAuthoritySource,byokSources,0}';
    v_binding_id := (v_byok_pin->>'bindingId')::uuid;
    v_operation := v_byok_pin->>'operation';
    if v_binding_id is distinct from (v_pins#>>'{workRouteSelection,bindingId}')::uuid
       or v_byok_pin#>>'{credentialHandle,id}' is distinct from v_pins#>>'{workRouteSelection,credentialHandleId}'
       or v_byok_pin#>>'{credentialHandle,epoch}' is distinct from v_pins#>>'{workRouteSelection,credentialEpoch}'
       or v_byok_pin->>'requestedModelId' is distinct from v_pins#>>'{workRouteSelection,requestedModelId}' then
      raise exception 'WORK_BYOK_SELECTION_PIN_MISMATCH' using errcode = 'P0001';
    end if;
    v_byok_source := private.read_byok_route_authority_source(
      v_run.user_id, p_workspace_id, v_binding_id, v_operation);
    if v_byok_source#>>'{routeBinding,deploymentRevisionId}' is distinct from v_baseline->>'deploymentRevisionId'
       or v_byok_source#>>'{routeBinding,configDigest}' is distinct from v_baseline->>'configDigest'
       or v_byok_source#>>'{entitlement,id}' is distinct from v_baseline->>'credentialEntitlementId'
       or v_byok_source#>>'{entitlement,evidenceDigest}' is distinct from v_baseline->>'entitlementEvidenceDigest'
       or v_byok_source->>'requestedModelId' is distinct from v_pins#>>'{workRouteSelection,requestedModelId}' then
      raise exception 'WORK_BYOK_AUTHORITY_PIN_MISMATCH' using errcode = 'P0001';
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
       or (v_run.kind = 'work' and v_lane.kind = 'noitra'
          and v_pins#>>'{workRouteSelection,kind}' = 'byok_model'
          and d.id = (v_baseline->>'deploymentRevisionId')::uuid)
       or (not (v_run.kind = 'war_soul' and v_lane.kind = 'soul')
          and not (v_run.kind = 'work' and v_lane.kind = 'noitra'
            and v_pins#>>'{workRouteSelection,kind}' = 'byok_model')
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
          or (v_run.kind = 'work' and v_lane.kind = 'noitra'
              and v_pins#>>'{workRouteSelection,kind}' = 'byok_model'
              and d.id = (v_baseline->>'deploymentRevisionId')::uuid)
          or (not (v_run.kind = 'war_soul' and v_lane.kind = 'soul')
              and not (v_run.kind = 'work' and v_lane.kind = 'noitra'
                and v_pins#>>'{workRouteSelection,kind}' = 'byok_model')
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


create or replace function private.read_execution_byok_authority_source(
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
  v_mode := case
    when v_run.kind = 'work' and v_quote.pins#>>'{routeAdmissionPins,workRouteSelection,kind}' = 'byok_model' then 'work'
    when v_run.kind = 'war_soul' then 'war_soul'
    when v_run.kind = 'war_noitra' then 'war_noitra'
    else null end;
  v_pinned_authority := v_quote.pins->'routeAuthoritySource';
  if v_mode is null or jsonb_typeof(v_pinned_authority) is distinct from 'object'
     or v_pinned_authority->>'workspaceId' is distinct from v_run.workspace_id::text
     or v_pinned_authority->>'ownerId' is distinct from v_run.user_id::text
     or v_pinned_authority#>>'{routePins,mode}' is distinct from v_mode
     or jsonb_typeof(v_pinned_authority->'byokSources') is distinct from 'array'
     or jsonb_array_length(v_pinned_authority->'byokSources') <> 1
     or v_pinned_authority#>>'{routePins,baseline,credentialHandleId}' is null
     or v_pinned_authority#>>'{routePins,baseline,deploymentRevisionId}' <> v_node.deployment_revision_id::text
     or v_pinned_authority#>>'{routePins,baseline,credentialEpoch}' <> v_node.credential_epoch::text
     or (v_mode = 'work' and (
       v_pinned_authority#>>'{routePins,workRouteSelection,kind}' is distinct from 'byok_model'
       or v_pinned_authority#>>'{routePins,workRouteSelection,bindingId}' <> v_node.grant_ref::text
       or v_pinned_authority#>>'{routePins,workRouteSelection,credentialHandleId}' <> v_pinned_authority#>>'{routePins,baseline,credentialHandleId}'
       or v_pinned_authority#>>'{routePins,workRouteSelection,credentialEpoch}' <> v_node.credential_epoch::text)) then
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
     or v_pinned_byok#>>'{credentialHandle,epoch}' <> v_node.credential_epoch::text
     or (v_mode = 'work' and v_pinned_byok->>'requestedModelId' is distinct from v_pinned_authority#>>'{routePins,workRouteSelection,requestedModelId}') then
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


reset role;
commit;
