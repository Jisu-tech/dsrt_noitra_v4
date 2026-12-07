-- Extend the plan-free raw BYOK route source to the exact War Soul quote authority.
-- This is source-only: provider dispatch remains gated until queue, persistence, and result paths are qualified.
begin;
set local role noitra_rpc_owner;
create or replace function private.read_work_byok_baseline_route_source_v1(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_lease_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
        when 'anthropic_messages_sse_v1' then 'noitra.anthropic.messages-sse.v1'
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
     or v_runtime->>'apiSurface' not in ('openai_chat_completions_sse_v1','anthropic_messages_sse_v1')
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
$$;
alter function private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint) from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
