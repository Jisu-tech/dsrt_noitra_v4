-- Create a live Work quote for one explicit BYOK model. The provider bills the
-- user's provider account directly. The route exposure ceiling constrains
-- internal route selection; it is not a provider-bill cap or a per-prompt price
-- estimate. No managed-pool funds are reserved. Run admission remains disabled
-- until its BYOK lane, quota, and settlement path is implemented.

begin;
set local role noitra_rpc_owner;

create function private.create_live_work_byok_quote(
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
     or p_request#>>'{mode,kind}' is distinct from 'work'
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
    where e.workspace_id=p_workspace and e.kind='work' and e.enabled) then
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

  select private.read_work_byok_quote_authority(p_actor,p_workspace,p_policy_revision,v_selection)
    into v_authority;
  if v_authority->>'workspaceId' is distinct from p_workspace::text
     or v_authority->>'ownerId' is distinct from p_actor::text
     or v_authority#>>'{routePins,mode}' is distinct from 'work'
     or v_authority#>>'{routePins,workRouteSelection,kind}' is distinct from 'byok_model'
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
    'schemaVersion',2,'quoteId',v_quote,'expiresAt',v_expires,'mode','work','profile','live',
    'providerBilling','direct_to_provider','providerCostEstimateUsdMicros',null,
    'costModelRevision',v_authority#>>'{routeProfile,costModelRevision}',
    'costModelDigest',v_authority#>>'{routeProfile,costModelDigest}');
end
$$;

alter function private.create_live_work_byok_quote(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
revoke all on function private.create_live_work_byok_quote(uuid,uuid,jsonb,text,text)
  from public,anon,authenticated,noitra_worker;
grant execute on function private.create_live_work_byok_quote(uuid,uuid,jsonb,text,text) to noitra_web;

reset role;
commit;
