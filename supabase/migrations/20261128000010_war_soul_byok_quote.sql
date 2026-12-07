-- Create a live War Soul quote for one exact BYOK route. This quotes internal route authority; it does not estimate or cap the provider invoice.
begin;
set local role noitra_rpc_owner;
grant select on public.policy_revisions to noitra_rpc_owner;
grant select, update on public.quotes to noitra_rpc_owner;

create function private.create_live_war_soul_byok_quote(
  p_actor uuid,
  p_workspace uuid,
  p_request jsonb,
  p_digest text,
  p_policy_revision text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text;
  v_policy public.policy_revisions%rowtype;
  v_selection jsonb;
  v_authority jsonb;
  v_cost_cap numeric;
  v_quote_limit integer;
  v_model_call_limit integer;
  v_dispatch_limit integer;
  v_window timestamptz;
  v_quote_count integer;
  v_quote uuid;
  v_expires timestamptz;
begin
  if p_actor is null or p_workspace is null or p_digest is null
     or p_digest !~ '^[0-9a-f]{64}$' or p_policy_revision is null
     or length(p_policy_revision) not between 1 and 128
     or p_request is null or jsonb_typeof(p_request) is distinct from 'object'
     or p_request->>'schemaVersion' is distinct from '2'
     or p_request#>>'{mode,kind}' is distinct from 'war_soul'
     or p_request#>>'{mode,routeSelection,kind}' is distinct from 'byok_model'
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array'
     or coalesce(jsonb_array_length(p_request#>'{input,attachmentIds}'),-1) > 4
     or jsonb_typeof(p_request#>'{input,text}') is distinct from 'string'
     or coalesce(length(btrim(p_request#>>'{input,text}')),0) = 0
     or coalesce(octet_length(p_request#>>'{input,text}'),16385) > 16384 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  v_selection := p_request#>'{mode,routeSelection}';

  perform 1 from public.workspaces w where w.id=p_workspace and w.state='active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_role='viewer' or not exists(select 1 from public.mode_entitlements e
    where e.workspace_id=p_workspace and e.kind='war_soul' and e.enabled) then
    raise exception 'MODE_FORBIDDEN' using errcode='P0001';
  end if;

  select p.* into v_policy from public.policy_revisions p
   where p.revision=p_policy_revision and p.state='approved'
     and p.policy->>'profile'='live' and p.policy->>'providerCalls'='true'
     and p.policy->>'externalEgress'='true' for share;
  if not found then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
  if coalesce(v_policy.policy#>>'{limits,quotesPerMinute}','') !~ '^[1-9][0-9]{0,3}$'
     or coalesce(v_policy.policy#>>'{limits,maxModelCalls}','') !~ '^[1-9][0-9]{0,1}$'
     or coalesce(v_policy.policy#>>'{planning,limits,maxProviderDispatchAttempts}','') !~ '^[1-4]$' then
    raise exception 'ADMISSION_POLICY_INVALID' using errcode='P0001';
  end if;
  v_quote_limit := (v_policy.policy#>>'{limits,quotesPerMinute}')::integer;
  v_model_call_limit := (v_policy.policy#>>'{limits,maxModelCalls}')::integer;
  v_dispatch_limit := (v_policy.policy#>>'{planning,limits,maxProviderDispatchAttempts}')::integer;
  if v_quote_limit > 1000 or v_model_call_limit > 64 then
    raise exception 'ADMISSION_POLICY_INVALID' using errcode='P0001';
  end if;
  v_model_call_limit := least(v_model_call_limit,v_dispatch_limit);

  select private.read_war_soul_byok_quote_authority(p_actor,p_workspace,p_policy_revision,v_selection)
    into v_authority;
  if v_authority->>'workspaceId' is distinct from p_workspace::text
     or v_authority->>'ownerId' is distinct from p_actor::text
     or v_authority#>>'{routePins,mode}' is distinct from 'war_soul'
     or v_authority#>>'{routePins,baseline,credentialHandleId}' is distinct from v_selection->>'credentialHandleId'
     or v_authority#>>'{routePins,baseline,credentialEpoch}' is distinct from v_selection->>'credentialEpoch'
     or v_authority#>>'{byokSources,0,requestedModelId}' is distinct from v_selection->>'requestedModelId'
     or v_authority#>>'{routeProfile,policyRevisionId}' is distinct from v_policy.id::text
     or jsonb_array_length(v_authority->'byokSources') <> 1 then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode='P0001';
  end if;
  if coalesce(v_authority#>>'{routeProfile,routePolicy,maxExposureUsdMicros}','') !~ '^[1-9][0-9]{0,18}$'
     or v_authority#>>'{routeProfile,routePolicy,revision}' is distinct from v_policy.revision
     or v_authority#>>'{routeProfile,costModelRevisionId}' is distinct from v_authority#>>'{routePins,costModelRevisionId}' then
    raise exception 'LIVE_COST_CEILING_UNAVAILABLE' using errcode='P0001';
  end if;
  v_cost_cap := (v_authority#>>'{routeProfile,routePolicy,maxExposureUsdMicros}')::numeric;
  if v_cost_cap > 9223372036854775807::numeric then
    raise exception 'LIVE_COST_CEILING_UNAVAILABLE' using errcode='P0001';
  end if;

  v_window := date_trunc('minute',statement_timestamp());
  insert into public.quote_rate_buckets(workspace_id,user_id,window_start,request_count)
  values(p_workspace,p_actor,v_window,1)
  on conflict(workspace_id,user_id) do update
    set window_start=case when public.quote_rate_buckets.window_start<>v_window then v_window else public.quote_rate_buckets.window_start end,
        request_count=case when public.quote_rate_buckets.window_start<>v_window then 1 else public.quote_rate_buckets.request_count+1 end
    where public.quote_rate_buckets.window_start<>v_window
       or public.quote_rate_buckets.request_count<v_quote_limit
  returning request_count into v_quote_count;
  if not found then raise exception 'RATE_LIMITED' using errcode='P0001'; end if;

  v_quote:=gen_random_uuid();
  v_expires:=clock_timestamp()+interval '120 seconds';
  insert into public.quotes(workspace_id,id,user_id,request_digest,proposal,expires_at,pins,limits)
  values(p_workspace,v_quote,p_actor,p_digest,p_request,v_expires,
    jsonb_build_object(
      'profile','live','billingMode','provider_direct_byok','policyRevisionId',v_policy.id,
      'payerRef',v_authority#>>'{routePins,baseline,payerRef}',
      'routeExposureCapUsdMicros',v_cost_cap::text,
      'routingPolicyRevisionId',v_authority#>>'{routePins,routingPolicyRevisionId}',
      'catalogSnapshotId',v_authority#>>'{routePins,catalogSnapshotId}',
      'costModelRevisionId',v_authority#>>'{routePins,costModelRevisionId}',
      'routeAdmissionPins',v_authority->'routePins','routeAuthoritySource',v_authority,
      'routeProfile',v_authority->'routeProfile'),
    jsonb_build_object('maxActions',1,'maxModelCalls',v_model_call_limit,
      'maxCostUsdMicros',v_cost_cap::text,'maxRepairs',0));

  perform private.pin_quote_intake_attachments(p_actor,p_workspace,v_quote,p_request);
  return jsonb_build_object(
    'schemaVersion',2,'quoteId',v_quote,'expiresAt',v_expires,'mode','war_soul','profile','live',
    'providerBilling','direct_to_provider','providerCostEstimateUsdMicros',null,
    'costModelRevision',v_authority#>>'{routeProfile,costModelRevision}',
    'costModelDigest',v_authority#>>'{routeProfile,costModelDigest}');
end
$$;

create function private.read_war_soul_byok_execution_exposure_policy(p_revision text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_policy jsonb;
  v_limits jsonb;
  v_resource jsonb;
  v_raw numeric;
  v_soul numeric;
  v_run numeric;
  v_rolling numeric;
  v_window integer;
  v_index integer;
  v_names text[] := array['token','request','compute_ms'];
  v_resource_unit text;
  v_per_units numeric;
  v_raw_units numeric;
  v_soul_units numeric;
  v_rolling_units numeric;
  v_resource_limits jsonb;
begin
  if p_revision is null or length(p_revision) not between 1 and 128 then
    raise exception 'WAR_SOUL_EXECUTION_POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select p.policy into v_policy
    from public.policy_revisions p
   where p.revision = p_revision and p.state = 'approved'
     and p.policy->>'profile' = 'live'
     and p.policy->>'providerCalls' = 'true'
     and p.policy->>'externalEgress' = 'true'
   for share;
  if not found then raise exception 'WAR_SOUL_EXECUTION_POLICY_UNAVAILABLE' using errcode = 'P0001'; end if;

  v_limits := v_policy->'warSoulByokExecutionExposure';
  if jsonb_typeof(v_limits) is distinct from 'object'
     or v_limits - array['schemaVersion','perRunUsdMicros','rawLaneUsdMicros','soulLaneUsdMicros',
       'rollingWindowSeconds','rollingUsdMicros','resourceLimits']::text[] <> '{}'::jsonb
     or not (v_limits ?& array['schemaVersion','perRunUsdMicros','rawLaneUsdMicros','soulLaneUsdMicros',
       'rollingWindowSeconds','rollingUsdMicros','resourceLimits'])
     or v_limits->>'schemaVersion' is distinct from '1'
     or coalesce(v_limits->>'perRunUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rawLaneUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'soulLaneUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rollingUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rollingWindowSeconds','') !~ '^[1-9][0-9]{0,6}$'
     or jsonb_typeof(v_limits->'resourceLimits') is distinct from 'array'
     or jsonb_array_length(case when jsonb_typeof(v_limits->'resourceLimits')='array'
       then v_limits->'resourceLimits' else '[]'::jsonb end) <> 3 then
    raise exception 'WAR_SOUL_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
  end if;
  v_run := (v_limits->>'perRunUsdMicros')::numeric;
  v_raw := (v_limits->>'rawLaneUsdMicros')::numeric;
  v_soul := (v_limits->>'soulLaneUsdMicros')::numeric;
  v_rolling := (v_limits->>'rollingUsdMicros')::numeric;
  v_window := (v_limits->>'rollingWindowSeconds')::integer;
  if greatest(v_run,v_raw,v_soul,v_rolling) > 9223372036854775807::numeric
     or v_raw+v_soul>v_run or v_run>v_rolling or v_window not between 60 and 2678400 then
    raise exception 'WAR_SOUL_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
  end if;

  v_resource_limits := '[]'::jsonb;
  for v_index in 0..2 loop
    v_resource := v_limits#>array['resourceLimits',v_index::text];
    if jsonb_typeof(v_resource) is distinct from 'object'
       or v_resource - array['resourceUnit','perRunUnits','rawLaneUnits','soulLaneUnits','rollingUnits']::text[] <> '{}'::jsonb
       or not (v_resource ?& array['resourceUnit','perRunUnits','rawLaneUnits','soulLaneUnits','rollingUnits'])
       or v_resource->>'resourceUnit' is distinct from v_names[v_index+1]
       or coalesce(v_resource->>'perRunUnits','') !~ '^[1-9][0-9]{0,18}$'
       or coalesce(v_resource->>'rawLaneUnits','') !~ '^[1-9][0-9]{0,18}$'
       or coalesce(v_resource->>'soulLaneUnits','') !~ '^[1-9][0-9]{0,18}$'
       or coalesce(v_resource->>'rollingUnits','') !~ '^[1-9][0-9]{0,18}$' then
      raise exception 'WAR_SOUL_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
    end if;
    v_per_units := (v_resource->>'perRunUnits')::numeric;
    v_raw_units := (v_resource->>'rawLaneUnits')::numeric;
    v_soul_units := (v_resource->>'soulLaneUnits')::numeric;
    v_rolling_units := (v_resource->>'rollingUnits')::numeric;
    if greatest(v_per_units,v_raw_units,v_soul_units,v_rolling_units)>9223372036854775807::numeric
       or v_raw_units+v_soul_units>v_per_units or v_per_units>v_rolling_units then
      raise exception 'WAR_SOUL_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
    end if;
    v_resource_limits := v_resource_limits || jsonb_build_array(jsonb_build_object(
      'resourceUnit',v_names[v_index+1], 'perRunUnits',v_per_units::text,
      'rawLaneUnits',v_raw_units::text, 'soulLaneUnits',v_soul_units::text,
      'rollingUnits',v_rolling_units::text));
  end loop;

  return jsonb_build_object('schemaVersion',1,'resourceUnit','provider_exposure_micros',
    'perRunUsdMicros',v_run::text,'rawLaneUsdMicros',v_raw::text,'soulLaneUsdMicros',v_soul::text,
    'rollingWindowSeconds',v_window,'rollingUsdMicros',v_rolling::text,
    'resourceLimits',v_resource_limits,'providerInvoiceCap',false);
end
$$;

create function private.create_live_war_soul_byok_quote_v2(
  p_actor uuid, p_workspace uuid, p_request jsonb, p_digest text, p_policy_revision text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_quote jsonb;
  v_exposure jsonb;
  v_quote_id uuid;
  v_route_cap numeric;
  v_max_model_calls integer;
begin
  v_quote := private.create_live_war_soul_byok_quote(p_actor,p_workspace,p_request,p_digest,p_policy_revision);
  v_quote_id := (v_quote->>'quoteId')::uuid;
  v_exposure := private.read_war_soul_byok_execution_exposure_policy(p_policy_revision);
  select (q.pins->>'routeExposureCapUsdMicros')::numeric,(q.limits->>'maxModelCalls')::integer
    into v_route_cap,v_max_model_calls
    from public.quotes q where q.workspace_id=p_workspace and q.id=v_quote_id and q.user_id=p_actor;
  if v_route_cap is null or v_max_model_calls is null then
    raise exception 'LIVE_COST_CEILING_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if (v_exposure->>'perRunUsdMicros')::numeric>v_route_cap then
    raise exception 'BYOK_EXECUTION_POLICY_EXCEEDS_ROUTE_EXPOSURE' using errcode = 'P0001';
  end if;
  if (v_exposure#>>'{resourceLimits,1,rawLaneUnits}')::numeric<v_max_model_calls
     or (v_exposure#>>'{resourceLimits,1,soulLaneUnits}')::numeric<v_max_model_calls then
    raise exception 'WAR_SOUL_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
  end if;
  update public.quotes q set pins=q.pins||jsonb_build_object('warSoulByokExecutionExposure',v_exposure)
   where q.workspace_id=p_workspace and q.id=v_quote_id and q.user_id=p_actor
     and q.pins->>'profile'='live' and q.pins->>'billingMode'='provider_direct_byok'
     and q.expires_at>clock_timestamp()
   returning q.id into v_quote_id;
  if not found then raise exception 'QUOTE_STALE' using errcode = 'P0001'; end if;
  return v_quote||jsonb_build_object('executionExposure',v_exposure||jsonb_build_object('reservationStatus','not_reserved'));
end
$$;

alter function private.create_live_war_soul_byok_quote(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
revoke all on function private.create_live_war_soul_byok_quote(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.read_war_soul_byok_execution_exposure_policy(text) owner to noitra_rpc_owner;
alter function private.create_live_war_soul_byok_quote_v2(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
revoke all on function private.read_war_soul_byok_execution_exposure_policy(text) from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.create_live_war_soul_byok_quote_v2(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_worker;
grant execute on function private.read_war_soul_byok_execution_exposure_policy(text) to noitra_rpc_owner;
grant execute on function private.create_live_war_soul_byok_quote_v2(uuid,uuid,jsonb,text,text) to noitra_web;

reset role;
commit;

