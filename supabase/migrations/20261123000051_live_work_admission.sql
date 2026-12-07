-- Live Work admission: pin a source-backed route cap, require one managed payer,
-- and reserve both the request unit and full USD-micros exposure before planning.

create function private.create_live_work_quote_with_route_authority(
  p_actor uuid, p_workspace uuid, p_request jsonb, p_digest text, p_policy_revision text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_policy public.policy_revisions%rowtype;
  v_authority jsonb;
  v_payer_ref text;
  v_grant_count integer;
  v_payer_count integer;
  v_grants_current boolean;
  v_quote_limit integer;
  v_model_call_limit integer;
  v_planning_limits jsonb;
  v_admission_planning_limits jsonb;
  v_policy_dispatch_limit integer;
  v_request_account uuid;
  v_cost_account uuid;
  v_cost_cap numeric;
  v_quote uuid;
  v_expires timestamptz;
  v_window timestamptz;
  v_quote_count integer;
begin
  if p_actor is null or p_workspace is null or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
     or p_policy_revision is null or length(p_policy_revision) not between 1 and 128
     or p_request is null or jsonb_typeof(p_request) <> 'object'
     or p_request->>'schemaVersion' is distinct from '1'
     or p_request#>>'{mode,kind}' is distinct from 'work'
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array'
     or coalesce(jsonb_array_length(p_request#>'{input,attachmentIds}'), -1) <> 0
     or jsonb_typeof(p_request#>'{input,text}') is distinct from 'string'
     or coalesce(length(btrim(p_request#>>'{input,text}')), 0) = 0
     or coalesce(octet_length(p_request#>>'{input,text}'), 16385) > 16384 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  perform 1 from public.workspaces w where w.id = p_workspace and w.state = 'active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role = 'viewer' then raise exception 'MODE_FORBIDDEN' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.mode_entitlements e
    where e.workspace_id = p_workspace and e.kind = 'work' and e.enabled) then
    raise exception 'MODE_FORBIDDEN' using errcode = 'P0001';
  end if;

  select p.* into v_policy from public.policy_revisions p
   where p.revision = p_policy_revision and p.state = 'approved'
     and p.policy->>'profile' = 'live' and p.policy->>'providerCalls' = 'true'
     and p.policy->>'externalEgress' = 'true' for share;
  if not found then raise exception 'ADMISSION_UNAVAILABLE' using errcode = 'P0001'; end if;
  if coalesce(v_policy.policy#>>'{limits,quotesPerMinute}', '') !~ '^[1-9][0-9]{0,3}$'
     or coalesce(v_policy.policy#>>'{limits,maxModelCalls}', '') !~ '^[1-9][0-9]{0,1}$'
     or coalesce(v_policy.policy->>'managedPoolPayerRef', '') !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' then
    raise exception 'ADMISSION_POLICY_INVALID' using errcode = 'P0001';
  end if;
  v_quote_limit := (v_policy.policy#>>'{limits,quotesPerMinute}')::integer;
  v_model_call_limit := (v_policy.policy#>>'{limits,maxModelCalls}')::integer;
  if v_quote_limit > 1000 or v_model_call_limit > 64 then
    raise exception 'ADMISSION_POLICY_INVALID' using errcode = 'P0001';
  end if;
  v_planning_limits := v_policy.policy#>'{planning,limits}';
  if jsonb_typeof(v_planning_limits) is distinct from 'object'
     or coalesce(v_planning_limits->>'maxProviderDispatchAttempts','') !~ '^[1-4]$' then
    raise exception 'ADMISSION_PLANNING_LIMITS_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_policy_dispatch_limit := (v_planning_limits->>'maxProviderDispatchAttempts')::integer;
  v_model_call_limit := least(v_model_call_limit,v_policy_dispatch_limit);
  v_admission_planning_limits := jsonb_set(v_planning_limits, '{maxProviderDispatchAttempts}',
    to_jsonb(v_model_call_limit), false);
  v_payer_ref := v_policy.policy->>'managedPoolPayerRef';

  select private.read_work_quote_route_authority(p_actor, p_workspace, p_policy_revision)
    into v_authority;
  if v_authority->>'workspaceId' is distinct from p_workspace::text
     or v_authority->>'ownerId' is distinct from p_actor::text
     or v_authority#>>'{routePins,mode}' is distinct from 'work'
     or v_authority#>>'{routeProfile,policyRevisionId}' is distinct from v_policy.id::text
     or jsonb_typeof(v_authority->'routePins') is distinct from 'object'
     or jsonb_typeof(v_authority->'grantSources') is distinct from 'array' then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select count(*)::integer, count(distinct g.value#>>'{grant,payerRef}')::integer,
    coalesce(bool_and(g.value->>'latestState' = 'active'
      and g.value->>'latestEventAction' = 'issued'
      and g.value->>'latestEpoch' = g.value#>>'{grant,grantEpoch}'
      and g.value#>>'{grant,mode}' = 'work'
      and (g.value#>>'{grant,validFromUtc}')::timestamptz <= clock_timestamp()
      and (g.value#>>'{grant,validUntilUtc}')::timestamptz > clock_timestamp()), false)
    into v_grant_count, v_payer_count, v_grants_current
    from jsonb_array_elements(v_authority->'grantSources') g(value);
  if v_grant_count = 0 or not v_grants_current or v_payer_count <> 1
     or exists (select 1 from jsonb_array_elements(v_authority->'grantSources') g(value)
       where g.value#>>'{grant,payerRef}' is distinct from v_payer_ref) then
    raise exception 'LIVE_PAYER_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if coalesce(v_authority#>>'{routeProfile,routePolicy,maxExposureUsdMicros}', '')
       !~ '^[1-9][0-9]{0,18}$' then
    raise exception 'LIVE_COST_CEILING_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_cost_cap := (v_authority#>>'{routeProfile,routePolicy,maxExposureUsdMicros}')::numeric;
  if v_cost_cap > 9223372036854775807::numeric
     or v_authority#>>'{routeProfile,routePolicy,revision}' is distinct from v_policy.revision
     or v_authority#>>'{routeProfile,costModelRevisionId}' is distinct from v_authority#>>'{routePins,costModelRevisionId}' then
    raise exception 'LIVE_COST_CEILING_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_window := date_trunc('minute', statement_timestamp());
  insert into public.quote_rate_buckets(workspace_id, user_id, window_start, request_count)
  values (p_workspace, p_actor, v_window, 1)
  on conflict (workspace_id, user_id) do update
    set window_start = case when public.quote_rate_buckets.window_start <> v_window then v_window else public.quote_rate_buckets.window_start end,
        request_count = case when public.quote_rate_buckets.window_start <> v_window then 1 else public.quote_rate_buckets.request_count + 1 end
    where public.quote_rate_buckets.window_start <> v_window
       or public.quote_rate_buckets.request_count < v_quote_limit
  returning request_count into v_quote_count;
  if not found then raise exception 'RATE_LIMITED' using errcode = 'P0001'; end if;

  select a.id into v_request_account from public.budget_accounts a
   where a.workspace_id = p_workspace and a.payer_ref = v_payer_ref and a.resource_unit = 'request'
     and a.period_start <= clock_timestamp() and a.period_end > clock_timestamp()
     and a.limit_units - a.held_units - a.spent_units >= 1
   order by a.period_end, a.id limit 1;
  select a.id into v_cost_account from public.budget_accounts a
   where a.workspace_id = p_workspace and a.payer_ref = v_payer_ref and a.resource_unit = 'usd_micros'
     and a.period_start <= clock_timestamp() and a.period_end > clock_timestamp()
     and a.limit_units::numeric - a.held_units::numeric - a.spent_units::numeric >= v_cost_cap
   order by a.period_end, a.id limit 1;
  if v_request_account is null or v_cost_account is null then
    raise exception 'QUOTA_EXCEEDED' using errcode = 'P0001';
  end if;
  perform a.id from public.budget_accounts a
   where a.workspace_id=p_workspace and a.id in (v_request_account,v_cost_account)
   order by a.id for share;
  if not exists (select 1 from public.budget_accounts a where a.workspace_id=p_workspace
      and a.id=v_request_account and a.payer_ref=v_payer_ref and a.resource_unit='request'
      and a.period_start<=clock_timestamp() and a.period_end>clock_timestamp()
      and a.limit_units-a.held_units-a.spent_units>=1)
     or not exists (select 1 from public.budget_accounts a where a.workspace_id=p_workspace
      and a.id=v_cost_account and a.payer_ref=v_payer_ref and a.resource_unit='usd_micros'
      and a.period_start<=clock_timestamp() and a.period_end>clock_timestamp()
      and a.limit_units::numeric-a.held_units::numeric-a.spent_units::numeric>=v_cost_cap) then
    raise exception 'QUOTA_EXCEEDED' using errcode = 'P0001';
  end if;

  v_quote := gen_random_uuid();
  v_expires := clock_timestamp() + interval '120 seconds';
  insert into public.quotes(workspace_id, id, user_id, request_digest, proposal, expires_at, pins, limits)
  values (p_workspace, v_quote, p_actor, p_digest, p_request, v_expires,
    jsonb_build_object('profile','live','policyRevisionId',v_policy.id,'payerRef',v_payer_ref,
      'requestBudgetAccountId',v_request_account,'usdMicrosBudgetAccountId',v_cost_account,
      'maxExposureUsdMicros',v_cost_cap::text,
      'routingPolicyRevisionId',v_authority#>>'{routePins,routingPolicyRevisionId}',
      'catalogSnapshotId',v_authority#>>'{routePins,catalogSnapshotId}',
      'costModelRevisionId',v_authority#>>'{routePins,costModelRevisionId}',
      'routeAdmissionPins',v_authority->'routePins','routeAuthoritySource',v_authority,
      'routeProfile',v_authority->'routeProfile'),
    jsonb_build_object('maxActions',1,'maxModelCalls',v_model_call_limit,
      'planning',v_admission_planning_limits,
      'maxRepairs',0,'maxCostUsdMicros',v_cost_cap::text));
  return jsonb_build_object('schemaVersion',1,'quoteId',v_quote,'expiresAt',v_expires,
    'mode','work','profile','live','currency','USD','maxCostUsdMicros',v_cost_cap::text,
    'costModelRevision',v_authority#>>'{routeProfile,costModelRevision}',
    'costModelDigest',v_authority#>>'{routeProfile,costModelDigest}');
end
$$;

create function private.admit_live_work_sealed(
  p_actor uuid, p_workspace uuid, p_request jsonb, p_intake_body jsonb,
  p_canonical_intake_body bytea, p_quote uuid, p_proposal_digest text,
  p_submit_digest text, p_input_digest text, p_key text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_quote public.quotes%rowtype;
  v_policy_revision text;
  v_payer_ref text;
  v_request_account uuid;
  v_cost_account uuid;
  v_cost_cap bigint;
  v_run uuid;
  v_lane uuid;
  v_input uuid;
  v_receipt jsonb;
  v_canonical_body jsonb;
begin
  if p_actor is null or p_workspace is null or p_request is null or p_intake_body is null
     or p_canonical_intake_body is null or p_quote is null
     or p_key is null or length(p_key) not between 8 and 180
     or p_proposal_digest is null or p_proposal_digest !~ '^[0-9a-f]{64}$'
     or p_submit_digest is null or p_submit_digest !~ '^[0-9a-f]{64}$'
     or p_input_digest is null or p_input_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_request) is distinct from 'object'
     or jsonb_typeof(p_intake_body) is distinct from 'object'
     or octet_length(p_canonical_intake_body) not between 1 and 65536
     or encode(extensions.digest(p_canonical_intake_body, 'sha256'), 'hex') <> p_input_digest then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  begin v_canonical_body := convert_from(p_canonical_intake_body, 'UTF8')::jsonb;
  exception when others then raise exception 'INVALID_SEALED_INTAKE' using errcode = 'P0001'; end;
  if v_canonical_body is distinct from p_intake_body
     or p_intake_body->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_intake_body->'attachments') is distinct from 'array'
     or jsonb_array_length(case when jsonb_typeof(p_intake_body->'attachments')='array'
       then p_intake_body->'attachments' else '[]'::jsonb end) <> 0
     or p_intake_body#>>'{taskTextSource,kind}' is distinct from 'prompt'
     or p_intake_body->>'originalText' is distinct from p_request#>>'{input,text}'
     or p_request->>'schemaVersion' is distinct from '1'
     or p_request#>>'{mode,kind}' is distinct from 'work'
     or jsonb_typeof(p_request#>'{input,text}') is distinct from 'string'
     or coalesce(length(btrim(p_request#>>'{input,text}')),0)=0
     or coalesce(octet_length(p_request#>>'{input,text}'),16385)>16384
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array'
     or p_request->'input'->'attachmentIds' is distinct from '[]'::jsonb then
    raise exception 'INVALID_SEALED_INTAKE' using errcode = 'P0001';
  end if;

  perform 1 from public.workspaces w where w.id = p_workspace and w.state = 'active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role = 'viewer' then raise exception 'MODE_FORBIDDEN' using errcode = 'P0001'; end if;

  insert into public.submission_keys(workspace_id,user_id,operation,key,request_digest,retain_until)
  values (p_workspace,p_actor,'work',p_key,p_submit_digest,clock_timestamp()+interval '7 days') on conflict do nothing;
  if not found then
    perform 1 from public.submission_keys s where s.workspace_id=p_workspace and s.user_id=p_actor
      and s.operation='work' and s.key=p_key for update;
    select s.request_digest,s.receipt into v_quote.request_digest,v_receipt from public.submission_keys s
     where s.workspace_id=p_workspace and s.user_id=p_actor and s.operation='work' and s.key=p_key;
    if v_quote.request_digest <> p_submit_digest then raise exception 'IDEMPOTENCY_CONFLICT' using errcode='P0001'; end if;
    if v_receipt is null then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
    return v_receipt;
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id=p_workspace and q.id=p_quote and q.user_id=p_actor for update;
  if not found then raise exception 'QUOTE_STALE' using errcode='P0001'; end if;
  if p_request->>'quoteId' is distinct from p_quote::text
     or v_quote.proposal <> (p_request-'quoteId') or v_quote.request_digest <> p_proposal_digest then
    raise exception 'QUOTE_MISMATCH' using errcode='P0001';
  end if;
  if v_quote.expires_at <= clock_timestamp() or v_quote.consumed_run_id is not null then
    raise exception 'QUOTE_STALE' using errcode='P0001';
  end if;
  if v_quote.pins->>'profile' is distinct from 'live'
     or coalesce(v_quote.pins->>'maxExposureUsdMicros','') !~ '^[1-9][0-9]{0,18}$' then
    raise exception 'PROFILE_MISMATCH' using errcode='P0001';
  end if;
  v_request_account := (v_quote.pins->>'requestBudgetAccountId')::uuid;
  v_cost_account := (v_quote.pins->>'usdMicrosBudgetAccountId')::uuid;
  v_cost_cap := (v_quote.pins->>'maxExposureUsdMicros')::bigint;
  v_payer_ref := v_quote.pins->>'payerRef';
  select p.revision into v_policy_revision from public.policy_revisions p
   where p.id=(v_quote.pins->>'policyRevisionId')::uuid and p.state='approved'
     and p.policy->>'profile'='live' and p.policy->>'providerCalls'='true'
     and p.policy->>'externalEgress'='true' and p.policy->>'managedPoolPayerRef'=v_payer_ref;
  if v_policy_revision is null or p_intake_body->>'intakePolicyRevision' is distinct from v_policy_revision then
    raise exception 'POLICY_UNAVAILABLE' using errcode='P0001';
  end if;
  if not exists (select 1 from public.mode_entitlements e
    where e.workspace_id=p_workspace and e.kind='work' and e.enabled) then
    raise exception 'MODE_FORBIDDEN' using errcode='P0001';
  end if;

  perform a.id from public.budget_accounts a
   where a.workspace_id=p_workspace and a.id in (v_request_account,v_cost_account)
   order by a.id for update;
  update public.budget_accounts set held_units=held_units+1,revision=revision+1
   where workspace_id=p_workspace and id=v_request_account and payer_ref=v_payer_ref
     and resource_unit='request' and period_start<=clock_timestamp() and period_end>clock_timestamp()
     and limit_units-held_units-spent_units>=1;
  if not found then raise exception 'QUOTA_EXCEEDED' using errcode='P0001'; end if;
  update public.budget_accounts set held_units=held_units+v_cost_cap,revision=revision+1
   where workspace_id=p_workspace and id=v_cost_account and payer_ref=v_payer_ref
     and resource_unit='usd_micros' and period_start<=clock_timestamp() and period_end>clock_timestamp()
     and limit_units::numeric-held_units::numeric-spent_units::numeric>=v_cost_cap::numeric;
  if not found then raise exception 'QUOTA_EXCEEDED' using errcode='P0001'; end if;

  v_run:=gen_random_uuid(); v_lane:=gen_random_uuid();
  insert into public.input_snapshots(workspace_id,id,schema_version,digest,payload,created_by)
  values(p_workspace,gen_random_uuid(),1,p_input_digest,p_intake_body,p_actor) returning id into v_input;
  insert into public.runs(workspace_id,id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
  values(p_workspace,v_run,p_actor,'work','queued',v_input,p_quote,p_submit_digest,
    jsonb_build_object('profile','live','policyRevisionId',v_quote.pins->'policyRevisionId',
      'routeAdmissionPins',v_quote.pins->'routeAdmissionPins','inputDigest',p_input_digest,
      'maxCostUsdMicros',v_cost_cap::text,'maxModelCalls',v_quote.limits->>'maxModelCalls'));
  insert into public.run_lanes(workspace_id,run_id,id,kind,status)
  values(p_workspace,v_run,v_lane,'noitra','queued');
  insert into public.reservations(workspace_id,run_id,lane_id,budget_account_id,resource_unit,idempotency_key,reserved_units,state)
  values (p_workspace,v_run,v_lane,v_request_account,'request',v_run::text||':request',1,'held'),
         (p_workspace,v_run,v_lane,v_cost_account,'usd_micros',v_run::text||':usd_micros',v_cost_cap,'held');
  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace,v_run,1,'RunAccepted',jsonb_build_object('profile','live','laneKinds',jsonb_build_array('noitra')));
  insert into public.jobs(workspace_id,run_id,lane_id,kind,state)
  values(p_workspace,v_run,v_lane,'noitra','ready');
  update public.quotes set consumed_run_id=v_run where workspace_id=p_workspace and id=p_quote;
  v_receipt:=jsonb_build_object('schemaVersion',1,'runId',v_run,'status','queued',
    'lanes',jsonb_build_array(jsonb_build_object('id',v_lane,'kind','noitra')),
    'admittedAt',clock_timestamp(),'statusUrl','/api/v1/workspaces/'||p_workspace||'/runs/'||v_run);
  update public.submission_keys set run_id=v_run,receipt=v_receipt
   where workspace_id=p_workspace and user_id=p_actor and operation='work' and key=p_key;
  return v_receipt;
end
$$;

alter function private.create_live_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
alter function private.admit_live_work_sealed(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.create_live_work_quote_with_route_authority(uuid,uuid,jsonb,text,text)
  from public,anon,authenticated,noitra_worker;
revoke all on function private.admit_live_work_sealed(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text)
  from public,anon,authenticated,noitra_worker;
grant execute on function private.create_live_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) to noitra_web;
grant execute on function private.admit_live_work_sealed(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text) to noitra_web;
reset role;
