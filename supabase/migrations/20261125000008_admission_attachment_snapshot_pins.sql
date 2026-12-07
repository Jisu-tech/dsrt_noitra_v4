-- Admit only sealed attachment metadata matching owner-authorized quote pins.
begin;
set local role noitra_rpc_owner;

create function private.lock_quote_input_attachments(p_actor uuid,p_workspace uuid,p_quote uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
 perform 1 from private.attachments a
  join private.quote_input_refs r on r.workspace_id=a.workspace_id and r.attachment_id=a.id
  where r.workspace_id=p_workspace and r.quote_id=p_quote and r.user_id=p_actor and a.owner_id=p_actor
  order by a.id for share of a;
end $$;
alter function private.lock_quote_input_attachments(uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.lock_quote_input_attachments(uuid,uuid,uuid) from public,anon,authenticated,noitra_web,noitra_worker;
create or replace function private.admit_fixture_work_sealed(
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
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_quote public.quotes%rowtype;
  v_policy_revision text;
  v_budget uuid;
  v_run uuid;
  v_lane uuid;
  v_input uuid;
  v_receipt jsonb;
  v_canonical_body jsonb;
  v_expected_snapshot jsonb;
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

  begin
    v_canonical_body := convert_from(p_canonical_intake_body, 'UTF8')::jsonb;
  exception when others then
    raise exception 'INVALID_SEALED_INTAKE' using errcode = 'P0001';
  end;
  if v_canonical_body is distinct from p_intake_body
     or p_intake_body->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_intake_body->'attachments') is distinct from 'array'
     or p_intake_body#>>'{taskTextSource,kind}' is distinct from 'prompt'
     or p_intake_body->>'originalText' is distinct from p_request#>>'{input,text}'
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array' then
    raise exception 'INVALID_SEALED_INTAKE' using errcode = 'P0001';
  end if;

  perform 1 from public.workspaces w where w.id = p_workspace and w.state = 'active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role = 'viewer' then raise exception 'MODE_FORBIDDEN' using errcode = 'P0001'; end if;

  insert into public.submission_keys(workspace_id, user_id, operation, key, request_digest, retain_until)
  values (p_workspace, p_actor, 'work', p_key, p_submit_digest, clock_timestamp() + interval '7 days')
  on conflict do nothing;
  if not found then
    perform 1 from public.submission_keys s
     where s.workspace_id = p_workspace and s.user_id = p_actor
       and s.operation = 'work' and s.key = p_key for update;
    select s.request_digest, s.receipt into v_quote.request_digest, v_receipt
      from public.submission_keys s
     where s.workspace_id = p_workspace and s.user_id = p_actor
       and s.operation = 'work' and s.key = p_key;
    if v_quote.request_digest <> p_submit_digest then raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001'; end if;
    if v_receipt is null then raise exception 'ADMISSION_UNAVAILABLE' using errcode = 'P0001'; end if;
    return v_receipt;
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id = p_workspace and q.id = p_quote and q.user_id = p_actor for update;
  if not found then raise exception 'QUOTE_STALE' using errcode = 'P0001'; end if;
  if p_request->>'quoteId' is distinct from p_quote::text
     or v_quote.proposal <> (p_request - 'quoteId')
     or v_quote.request_digest <> p_proposal_digest then
    raise exception 'QUOTE_MISMATCH' using errcode = 'P0001';
  end if;
  if v_quote.expires_at <= clock_timestamp() or v_quote.consumed_run_id is not null then
    raise exception 'QUOTE_STALE' using errcode = 'P0001';
  end if;
  if v_quote.pins->>'profile' is distinct from 'fixture' then raise exception 'PROFILE_MISMATCH' using errcode = 'P0001'; end if;
  perform private.lock_quote_input_attachments(p_actor,p_workspace,p_quote);
  v_expected_snapshot:=private.get_quote_intake_snapshot(p_actor,p_workspace,p_quote,p_request#>'{input,attachmentIds}');
  if p_intake_body->'attachments' is distinct from v_expected_snapshot->'attachments'
     or (jsonb_array_length(p_request#>'{input,attachmentIds}')>0
       and p_intake_body->>'intakePolicyRevision' is distinct from v_expected_snapshot->>'intakePolicyRevision') then
    raise exception 'INVALID_SEALED_INTAKE' using errcode='P0001';
  end if;
  select p.revision into v_policy_revision from public.policy_revisions p
   where p.id = (v_quote.pins->>'policyRevisionId')::uuid and p.state = 'approved';
  if v_policy_revision is null or p_intake_body->>'intakePolicyRevision' is distinct from v_policy_revision then
    raise exception 'POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.mode_entitlements e
    where e.workspace_id = p_workspace and e.kind = 'work' and e.enabled) then
    raise exception 'MODE_FORBIDDEN' using errcode = 'P0001';
  end if;

  v_budget := (v_quote.pins->>'budgetAccountId')::uuid;
  update public.budget_accounts
     set held_units = held_units + 1, revision = revision + 1
   where workspace_id = p_workspace and id = v_budget and resource_unit = 'request'
     and period_start <= clock_timestamp() and period_end > clock_timestamp()
     and limit_units - held_units - spent_units >= 1
   returning id into v_budget;
  if not found then raise exception 'QUOTA_EXCEEDED' using errcode = 'P0001'; end if;

  v_run := gen_random_uuid();
  v_lane := gen_random_uuid();
  insert into public.input_snapshots(workspace_id, id, schema_version, digest, payload, created_by)
  values (p_workspace, gen_random_uuid(), 1, p_input_digest, p_intake_body, p_actor)
  returning id into v_input;
  insert into public.runs(workspace_id, id, user_id, kind, status, input_id, quote_id, manifest_digest, manifest)
  values (p_workspace, v_run, p_actor, 'work', 'queued', v_input, p_quote, p_submit_digest,
    jsonb_build_object('profile', 'fixture', 'policyRevisionId', v_quote.pins->'policyRevisionId', 'inputDigest', p_input_digest));
  insert into private.run_input_refs(workspace_id,run_id,quote_id,user_id,position,attachment_id,version_id,access_epoch)
  select workspace_id,v_run,quote_id,user_id,position,attachment_id,version_id,access_epoch
   from private.quote_input_refs where workspace_id=p_workspace and quote_id=p_quote and user_id=p_actor;
  insert into public.run_lanes(workspace_id, run_id, id, kind, status)
  values (p_workspace, v_run, v_lane, 'noitra', 'queued');
  insert into public.reservations(workspace_id, run_id, lane_id, budget_account_id, resource_unit, idempotency_key, reserved_units, state)
  values (p_workspace, v_run, v_lane, v_budget, 'request', v_run::text || ':request', 1, 'held');
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace, v_run, 1, 'RunAccepted', jsonb_build_object('profile', 'fixture', 'laneKinds', jsonb_build_array('noitra')));
  insert into public.jobs(workspace_id, run_id, lane_id, kind, state)
  values (p_workspace, v_run, v_lane, 'noitra', 'ready');
  update public.quotes set consumed_run_id = v_run where workspace_id = p_workspace and id = p_quote;
  v_receipt := jsonb_build_object('schemaVersion', 1, 'runId', v_run, 'status', 'queued',
    'lanes', jsonb_build_array(jsonb_build_object('id', v_lane, 'kind', 'noitra')),
    'admittedAt', clock_timestamp(), 'statusUrl', '/api/v1/workspaces/' || p_workspace || '/runs/' || v_run);
  update public.submission_keys set run_id = v_run, receipt = v_receipt
   where workspace_id = p_workspace and user_id = p_actor and operation = 'work' and key = p_key;
  return v_receipt;
end
$$;

create or replace function private.admit_live_work_sealed(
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
  v_expected_snapshot jsonb;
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
     or p_intake_body#>>'{taskTextSource,kind}' is distinct from 'prompt'
     or p_intake_body->>'originalText' is distinct from p_request#>>'{input,text}'
     or p_request->>'schemaVersion' is distinct from '1'
     or p_request#>>'{mode,kind}' is distinct from 'work'
     or jsonb_typeof(p_request#>'{input,text}') is distinct from 'string'
     or coalesce(length(btrim(p_request#>>'{input,text}')),0)=0
     or coalesce(octet_length(p_request#>>'{input,text}'),16385)>16384
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array'
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array' then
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
  perform private.lock_quote_input_attachments(p_actor,p_workspace,p_quote);
  v_expected_snapshot:=private.get_quote_intake_snapshot(p_actor,p_workspace,p_quote,p_request#>'{input,attachmentIds}');
  if p_intake_body->'attachments' is distinct from v_expected_snapshot->'attachments'
     or (jsonb_array_length(p_request#>'{input,attachmentIds}')>0
       and p_intake_body->>'intakePolicyRevision' is distinct from v_expected_snapshot->>'intakePolicyRevision') then
    raise exception 'INVALID_SEALED_INTAKE' using errcode='P0001';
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
  insert into private.run_input_refs(workspace_id,run_id,quote_id,user_id,position,attachment_id,version_id,access_epoch)
  select workspace_id,v_run,quote_id,user_id,position,attachment_id,version_id,access_epoch
   from private.quote_input_refs where workspace_id=p_workspace and quote_id=p_quote and user_id=p_actor;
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
reset role;
commit;
