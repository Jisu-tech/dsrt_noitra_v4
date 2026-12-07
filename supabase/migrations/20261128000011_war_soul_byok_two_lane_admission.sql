-- Atomically admit one War Soul Raw/Soul comparison with the same exact BYOK deployment.
-- Holds are internal resource bounds and do not cap the user's provider invoice.
begin;
set local role noitra_rpc_owner;

grant select, insert, update on public.quotes, public.runs, public.run_lanes,
  public.input_snapshots, public.budget_accounts, public.reservations,
  public.submission_keys, public.run_events, public.jobs to noitra_rpc_owner;
grant select, insert on private.run_input_refs to noitra_rpc_owner;
grant select on private.quote_input_refs, public.assessment_taxonomy_revisions,
  public.assessment_policy_live_status, public.policy_revisions,
  public.mode_entitlements, public.workspaces, public.memberships to noitra_rpc_owner;

create function private.admit_live_war_soul_byok_sealed_v2(
  p_actor uuid,
  p_workspace uuid,
  p_request jsonb,
  p_intake_body jsonb,
  p_canonical_intake_body bytea,
  p_quote uuid,
  p_proposal_digest text,
  p_submit_digest text,
  p_input_digest text,
  p_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_membership_role text;
  v_quote public.quotes%rowtype;
  v_policy public.policy_revisions%rowtype;
  v_current_authority jsonb;
  v_expected_snapshot jsonb;
  v_exposure jsonb;
  v_taxonomy_id uuid;
  v_policy_revision text;
  v_payer_ref text;
  v_selection jsonb;
  v_run uuid;
  v_input uuid;
  v_raw_lane uuid;
  v_soul_lane uuid;
  v_account uuid;
  v_receipt jsonb;
  v_existing_digest text;
  v_existing_receipt jsonb;
  v_inserted boolean;
  v_now timestamptz;
  v_period_end timestamptz;
  v_window_seconds integer;
  v_max_model_calls integer;
  v_hold jsonb;
  v_resource text;
  v_raw_units numeric;
  v_soul_units numeric;
  v_per_run_units numeric;
  v_rolling_units numeric;
  v_used_units numeric;
  v_lane_id uuid;
  v_lane_kind text;
  v_units numeric;
  v_status_url text;
begin
  if p_actor is null or p_workspace is null or p_quote is null
     or p_request is null or jsonb_typeof(p_request) is distinct from 'object'
     or p_request->>'schemaVersion' is distinct from '2'
     or p_request#>>'{mode,kind}' is distinct from 'war_soul'
     or p_request#>>'{mode,routeSelection,kind}' is distinct from 'byok_model'
     or jsonb_typeof(p_request#>'{input,text}') is distinct from 'string'
     or coalesce(length(btrim(p_request#>>'{input,text}')),0)=0
     or coalesce(octet_length(p_request#>>'{input,text}'),16385)>16384
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array'
     or jsonb_array_length(case when jsonb_typeof(p_request#>'{input,attachmentIds}')='array'
       then p_request#>'{input,attachmentIds}' else '[]'::jsonb end)>4
     or p_intake_body is null or jsonb_typeof(p_intake_body) is distinct from 'object'
     or p_canonical_intake_body is null
     or octet_length(p_canonical_intake_body) not between 1 and 65536
     or p_quote is distinct from nullif(p_request->>'quoteId','')::uuid
     or coalesce(p_proposal_digest,'') !~ '^[0-9a-f]{64}$'
     or coalesce(p_submit_digest,'') !~ '^[0-9a-f]{64}$'
     or coalesce(p_input_digest,'') !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(p_canonical_intake_body,'sha256'),'hex')<>p_input_digest
     or p_key is null or length(p_key) not between 8 and 180 then
    raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;

  begin
    if convert_from(p_canonical_intake_body,'UTF8')::jsonb is distinct from p_intake_body then
      raise exception 'INVALID_SEALED_INTAKE' using errcode='P0001';
    end if;
  exception when character_not_in_repertoire or invalid_text_representation then
    raise exception 'INVALID_SEALED_INTAKE' using errcode='P0001';
  end;
  if p_intake_body->>'schemaVersion' is distinct from '1'
     or p_intake_body->>'originalText' is distinct from p_request#>>'{input,text}'
     or p_intake_body#>>'{taskTextSource,kind}' is distinct from 'prompt'
     or jsonb_typeof(p_intake_body->'attachments') is distinct from 'array'
     or jsonb_array_length(p_intake_body->'attachments')>4 then
    raise exception 'INVALID_SEALED_INTAKE' using errcode='P0001';
  end if;
  v_selection:=p_request#>'{mode,routeSelection}';

  perform 1 from public.workspaces w
   where w.id=p_workspace and w.state='active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  select m.role into v_membership_role from public.memberships m
   where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share;
  if v_membership_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_membership_role='viewer' or not exists(
    select 1 from public.mode_entitlements e
     where e.workspace_id=p_workspace and e.kind='war_soul' and e.enabled
  ) then raise exception 'MODE_FORBIDDEN' using errcode='P0001'; end if;

  insert into public.submission_keys(workspace_id,user_id,operation,key,request_digest,retain_until)
  values(p_workspace,p_actor,'war_soul',p_key,p_submit_digest,clock_timestamp()+interval '7 days')
  on conflict do nothing returning true into v_inserted;
  if not coalesce(v_inserted,false) then
    select s.request_digest,s.receipt into v_existing_digest,v_existing_receipt
      from public.submission_keys s
     where s.workspace_id=p_workspace and s.user_id=p_actor
       and s.operation='war_soul' and s.key=p_key for update;
    if v_existing_digest is distinct from p_submit_digest then
      raise exception 'IDEMPOTENCY_CONFLICT' using errcode='P0001';
    end if;
    if v_existing_receipt is null then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
    return v_existing_receipt;
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id=p_workspace and q.id=p_quote and q.user_id=p_actor for update;
  if not found then raise exception 'QUOTE_STALE' using errcode='P0001'; end if;
  if p_request-'quoteId' is distinct from v_quote.proposal
     or v_quote.request_digest is distinct from p_proposal_digest then
    raise exception 'QUOTE_MISMATCH' using errcode='P0001';
  end if;
  if v_quote.expires_at<=clock_timestamp() or v_quote.consumed_run_id is not null then
    raise exception 'QUOTE_STALE' using errcode='P0001';
  end if;
  if v_quote.pins->>'profile' is distinct from 'live'
     or v_quote.pins->>'billingMode' is distinct from 'provider_direct_byok'
     or jsonb_typeof(v_quote.pins->'routeAdmissionPins') is distinct from 'object'
     or jsonb_typeof(v_quote.pins->'routeAuthoritySource') is distinct from 'object'
     or jsonb_typeof(v_quote.pins->'warSoulByokExecutionExposure') is distinct from 'object'
     or jsonb_typeof(v_quote.limits) is distinct from 'object' then
    raise exception 'PROFILE_MISMATCH' using errcode='P0001';
  end if;

  perform private.lock_quote_input_attachments(p_actor,p_workspace,p_quote);
  v_expected_snapshot:=private.get_quote_intake_snapshot(
    p_actor,p_workspace,p_quote,p_request#>'{input,attachmentIds}');
  if p_intake_body->'attachments' is distinct from v_expected_snapshot->'attachments'
     or (jsonb_array_length(p_request#>'{input,attachmentIds}')>0
       and p_intake_body->>'intakePolicyRevision' is distinct from v_expected_snapshot->>'intakePolicyRevision') then
    raise exception 'INVALID_SEALED_INTAKE' using errcode='P0001';
  end if;

  select p.* into v_policy from public.policy_revisions p
   where p.id=(v_quote.pins->>'policyRevisionId')::uuid
     and p.state='approved' and p.policy->>'profile'='live'
     and p.policy->>'providerCalls'='true' and p.policy->>'externalEgress'='true'
   for share;
  if not found or p_intake_body->>'intakePolicyRevision' is distinct from v_policy.revision then
    raise exception 'POLICY_UNAVAILABLE' using errcode='P0001';
  end if;
  if coalesce(v_policy.policy->>'assessmentTaxonomyRevisionId','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'ASSESSMENT_TAXONOMY_UNAVAILABLE' using errcode='P0001';
  end if;
  v_taxonomy_id:=(v_policy.policy->>'assessmentTaxonomyRevisionId')::uuid;
  if not exists(select 1 from public.assessment_taxonomy_revisions t where t.id=v_taxonomy_id) then
    raise exception 'ASSESSMENT_TAXONOMY_UNAVAILABLE' using errcode='P0001';
  end if;
   perform 1 from public.assessment_policy_live_status s
    where s.policy_revision_id=v_policy.id and s.status='active' for share;
   if not found then
    raise exception 'POLICY_UNAVAILABLE' using errcode='P0001';
  end if;

  v_policy_revision:=v_policy.revision;
  v_payer_ref:=v_quote.pins->>'payerRef';
  if v_payer_ref is null
     or v_quote.pins#>>'{routeAdmissionPins,baseline,payerRef}' is distinct from v_payer_ref
     or v_quote.pins#>>'{routeAdmissionPins,baseline,credentialHandleId}' is distinct from v_selection->>'credentialHandleId'
     or v_quote.pins#>>'{routeAdmissionPins,baseline,credentialEpoch}' is distinct from v_selection->>'credentialEpoch'
     or v_quote.pins#>>'{routeAuthoritySource,byokSources,0,requestedModelId}' is distinct from v_selection->>'requestedModelId' then
    raise exception 'QUOTE_MISMATCH' using errcode='P0001';
  end if;
  select private.read_war_soul_byok_quote_authority(p_actor,p_workspace,v_policy_revision,v_selection)
    into v_current_authority;
  if v_current_authority->>'workspaceId' is distinct from p_workspace::text
     or v_current_authority->>'ownerId' is distinct from p_actor::text
     or v_current_authority->'routePins' is distinct from v_quote.pins->'routeAdmissionPins'
     or v_current_authority->'routeProfile' is distinct from v_quote.pins->'routeProfile'
     or v_current_authority->'byokSources' is distinct from v_quote.pins#>'{routeAuthoritySource,byokSources}' then
    raise exception 'ROUTE_UNAVAILABLE' using errcode='P0001';
  end if;

  v_exposure:=private.read_war_soul_byok_execution_exposure_policy(v_policy_revision);
  if v_exposure is distinct from v_quote.pins->'warSoulByokExecutionExposure'
     or coalesce(v_quote.pins#>>'{routeExposureCapUsdMicros}','') !~ '^[1-9][0-9]{0,18}$'
     or (v_exposure->>'perRunUsdMicros')::numeric>(v_quote.pins->>'routeExposureCapUsdMicros')::numeric then
    raise exception 'WAR_SOUL_EXECUTION_POLICY_EXCEEDS_ROUTE_EXPOSURE' using errcode='P0001';
  end if;
  if coalesce(v_quote.limits->>'maxModelCalls','') !~ '^[1-9][0-9]{0,2}$' then
    raise exception 'ADMISSION_POLICY_INVALID' using errcode='P0001';
  end if;
  v_max_model_calls:=(v_quote.limits->>'maxModelCalls')::integer;
  v_window_seconds:=(v_exposure->>'rollingWindowSeconds')::integer;
  if v_max_model_calls>64 or v_window_seconds not between 60 and 2678400 then
    raise exception 'ADMISSION_POLICY_INVALID' using errcode='P0001';
  end if;

  -- Serialize each payer/resource rolling-window check in canonical order.
  foreach v_resource in array array['compute_ms','provider_exposure_micros','request','token'] loop
    perform pg_advisory_xact_lock(hashtextextended(p_workspace::text||':'||v_payer_ref||':'||v_resource,0));
  end loop;
  v_now:=clock_timestamp();
  v_period_end:=v_now+make_interval(secs=>v_window_seconds);

  -- Build the exact per-lane reservation bounds from immutable quote pins.
  for v_hold in
    select value from jsonb_array_elements(jsonb_build_array(
      jsonb_build_object('resourceUnit','provider_exposure_micros',
        'perRunUnits',v_exposure->>'perRunUsdMicros','rollingUnits',v_exposure->>'rollingUsdMicros',
        'rawLaneUnits',v_exposure->>'rawLaneUsdMicros','soulLaneUnits',v_exposure->>'soulLaneUsdMicros'),
      (v_exposure->'resourceLimits'->0)||jsonb_build_object('perRunUnits',v_exposure->'resourceLimits'->0->'perRunUnits',
        'rollingUnits',v_exposure->'resourceLimits'->0->'rollingUnits',
        'rawLaneUnits',v_exposure->'resourceLimits'->0->'rawLaneUnits','soulLaneUnits',v_exposure->'resourceLimits'->0->'soulLaneUnits'),
      (v_exposure->'resourceLimits'->1)||jsonb_build_object('perRunUnits',v_exposure->'resourceLimits'->1->'perRunUnits',
        'rollingUnits',v_exposure->'resourceLimits'->1->'rollingUnits',
        'rawLaneUnits',v_exposure->'resourceLimits'->1->'rawLaneUnits','soulLaneUnits',v_exposure->'resourceLimits'->1->'soulLaneUnits'),
      (v_exposure->'resourceLimits'->2)||jsonb_build_object('perRunUnits',v_exposure->'resourceLimits'->2->'perRunUnits',
        'rollingUnits',v_exposure->'resourceLimits'->2->'rollingUnits',
        'rawLaneUnits',v_exposure->'resourceLimits'->2->'rawLaneUnits','soulLaneUnits',v_exposure->'resourceLimits'->2->'soulLaneUnits')
    )) as item(value)
  loop
    v_resource:=v_hold->>'resourceUnit';
    v_raw_units:=(v_hold->>'rawLaneUnits')::numeric;
    v_soul_units:=(v_hold->>'soulLaneUnits')::numeric;
    v_per_run_units:=(v_hold->>'perRunUnits')::numeric;
    v_rolling_units:=(v_hold->>'rollingUnits')::numeric;
    if v_resource not in ('provider_exposure_micros','token','request','compute_ms')
       or v_raw_units<=0 or v_soul_units<=0 or v_raw_units+v_soul_units>v_per_run_units
       or v_per_run_units>v_rolling_units or v_rolling_units>9223372036854775807::numeric
       or v_raw_units>9223372036854775807::numeric or v_soul_units>9223372036854775807::numeric then
      raise exception 'WAR_SOUL_EXECUTION_POLICY_INVALID' using errcode='P0001';
    end if;
    if v_resource='request' and least(v_raw_units,v_soul_units)<v_max_model_calls then
      raise exception 'WAR_SOUL_EXECUTION_POLICY_INVALID' using errcode='P0001';
    end if;
    select coalesce(sum(case when r.state='held' then r.reserved_units::numeric
      else coalesce(r.settled_units,0)::numeric end),0)
      into v_used_units
      from public.reservations r
      join public.budget_accounts a on a.workspace_id=r.workspace_id and a.id=r.budget_account_id
      join public.runs run on run.workspace_id=r.workspace_id and run.id=r.run_id
     where r.workspace_id=p_workspace and a.payer_ref=v_payer_ref
       and r.resource_unit=v_resource and r.state in ('held','settled','overage')
       and (r.state='held' or run.created_at>v_now-make_interval(secs=>v_window_seconds));
    if v_used_units+v_raw_units+v_soul_units>v_rolling_units then
      raise exception 'QUOTA_EXCEEDED' using errcode='P0001';
    end if;
  end loop;

  v_run:=gen_random_uuid();
  v_raw_lane:=gen_random_uuid();
  v_soul_lane:=gen_random_uuid();
  insert into public.input_snapshots(workspace_id,id,schema_version,digest,payload,created_by)
  values(p_workspace,gen_random_uuid(),1,p_input_digest,p_intake_body,p_actor) returning id into v_input;
  insert into public.runs(workspace_id,id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
  values(p_workspace,v_run,p_actor,'war_soul','queued',v_input,p_quote,p_submit_digest,jsonb_build_object(
    'profile','live','apiVersion',2,'billingMode','provider_direct_byok','providerBilling','direct_to_provider',
    'providerInvoiceCap',false,'policyRevisionId',v_policy.id,
    'routeSelection',v_selection,'routeAdmissionPins',v_quote.pins->'routeAdmissionPins',
    'routeAuthoritySource',v_quote.pins->'routeAuthoritySource',
    'warSoulByokExecutionExposure',v_exposure,'inputDigest',p_input_digest,
    'maxModelCalls',v_max_model_calls));
  insert into private.run_input_refs(workspace_id,run_id,quote_id,user_id,position,attachment_id,version_id,access_epoch)
  select workspace_id,v_run,quote_id,user_id,position,attachment_id,version_id,access_epoch
    from private.quote_input_refs
   where workspace_id=p_workspace and quote_id=p_quote and user_id=p_actor;
  insert into public.run_lanes(workspace_id,run_id,id,kind,status)
  values(p_workspace,v_run,v_raw_lane,'raw','queued'),(p_workspace,v_run,v_soul_lane,'soul','queued');

  for v_hold in
    select value from jsonb_array_elements(jsonb_build_array(
      jsonb_build_object('resourceUnit','provider_exposure_micros',
        'rawLaneUnits',v_exposure->>'rawLaneUsdMicros','soulLaneUnits',v_exposure->>'soulLaneUsdMicros'),
      jsonb_build_object('resourceUnit',v_exposure#>>'{resourceLimits,0,resourceUnit}',
        'rawLaneUnits',v_exposure#>>'{resourceLimits,0,rawLaneUnits}','soulLaneUnits',v_exposure#>>'{resourceLimits,0,soulLaneUnits}'),
      jsonb_build_object('resourceUnit',v_exposure#>>'{resourceLimits,1,resourceUnit}',
        'rawLaneUnits',v_exposure#>>'{resourceLimits,1,rawLaneUnits}','soulLaneUnits',v_exposure#>>'{resourceLimits,1,soulLaneUnits}'),
      jsonb_build_object('resourceUnit',v_exposure#>>'{resourceLimits,2,resourceUnit}',
        'rawLaneUnits',v_exposure#>>'{resourceLimits,2,rawLaneUnits}','soulLaneUnits',v_exposure#>>'{resourceLimits,2,soulLaneUnits}')
    )) as item(value)
  loop
    v_resource:=v_hold->>'resourceUnit';
    v_raw_units:=(v_hold->>'rawLaneUnits')::numeric;
    v_soul_units:=(v_hold->>'soulLaneUnits')::numeric;
    insert into public.budget_accounts(workspace_id,payer_ref,resource_unit,period_start,period_end,
      limit_units,held_units,spent_units,revision)
    values(p_workspace,v_payer_ref,v_resource,v_now,v_period_end,
      (v_raw_units+v_soul_units)::bigint,(v_raw_units+v_soul_units)::bigint,0,1)
    returning id into v_account;
    insert into public.reservations(workspace_id,run_id,lane_id,budget_account_id,resource_unit,
      idempotency_key,reserved_units,state)
    values(p_workspace,v_run,v_raw_lane,v_account,v_resource,v_run::text||':raw:'||v_resource,v_raw_units::bigint,'held'),
          (p_workspace,v_run,v_soul_lane,v_account,v_resource,v_run::text||':soul:'||v_resource,v_soul_units::bigint,'held');
  end loop;

  insert into public.jobs(workspace_id,run_id,lane_id,kind,state)
  values(p_workspace,v_run,v_raw_lane,'raw','ready'),(p_workspace,v_run,v_soul_lane,'soul','ready');
  perform private.schedule_assessment_pipeline(p_workspace,v_run,v_policy.id,v_taxonomy_id,1);

  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace,v_run,1,'RunAccepted',jsonb_build_object(
    'profile','live','laneKinds',jsonb_build_array('raw','soul')));

  update public.quotes set consumed_run_id=v_run
   where workspace_id=p_workspace and id=p_quote and user_id=p_actor and consumed_run_id is null;
  if not found then raise exception 'QUOTE_STALE' using errcode='P0001'; end if;
  v_status_url:='/api/v1/workspaces/'||p_workspace::text||'/runs/'||v_run::text;
  v_receipt:=jsonb_build_object('schemaVersion',2,'runId',v_run,'status','queued','mode','war_soul',
    'providerBilling','direct_to_provider','providerCostEstimateUsdMicros',null,
    'reservationStatus','held','providerInvoiceCap',false,
    'lanes',jsonb_build_array(jsonb_build_object('id',v_raw_lane,'kind','raw'),
      jsonb_build_object('id',v_soul_lane,'kind','soul')),
    'admittedAt',v_now,'statusUrl',v_status_url);
  update public.submission_keys set run_id=v_run,receipt=v_receipt
   where workspace_id=p_workspace and user_id=p_actor and operation='war_soul' and key=p_key;
  if not found then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
  return v_receipt;
end
$$;

alter function private.admit_live_war_soul_byok_sealed_v2(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text) owner to noitra_rpc_owner;
revoke all on function private.admit_live_war_soul_byok_sealed_v2(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text) from public,anon,authenticated,noitra_worker;
grant execute on function private.admit_live_war_soul_byok_sealed_v2(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text) to noitra_web;

reset role;
commit;

