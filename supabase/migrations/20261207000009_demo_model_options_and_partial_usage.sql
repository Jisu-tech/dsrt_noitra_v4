begin;

create function private.list_demo_model_options_v1(
  p_actor_id uuid,p_workspace_id uuid,p_credential_handle_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_handle record;
  v_models jsonb;
begin
  if p_actor_id is null or p_workspace_id is null or p_credential_handle_id is null then
    raise exception 'DEMO_EXECUTION_REQUEST_INVALID' using errcode='P0001';
  end if;
  select h.id,h.owner_id,h.provider_id,h.epoch,h.state,h.allowed_data_classes,h.provider_verified_at
    into v_handle from public.credential_handles h
    join public.memberships m on m.workspace_id=h.workspace_id and m.user_id=p_actor_id and m.state='active' and m.role='owner'
    join public.workspaces w on w.id=h.workspace_id and w.state='active'
   where h.workspace_id=p_workspace_id and h.id=p_credential_handle_id and h.owner_id=p_actor_id;
  if not found or v_handle.state <> 'active' or v_handle.provider_id <> 'groq'
     or v_handle.provider_verified_at is null or v_handle.provider_verified_at < statement_timestamp()-interval '7 days'
     or not ('workspace_private'=any(v_handle.allowed_data_classes)) then
    raise exception 'DEMO_EXECUTION_CREDENTIAL_UNAVAILABLE' using errcode='P0001';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'modelId',m.model_id,'displayName',m.display_name,'lifecycle',m.lifecycle,
    'accountObservedAtUtc',m.observed_at,
    'modelFactsCandidateId',f.id,'modelFactsObservationId',f.candidate#>>'{evidence,0,observationId}',
    'modelFactsObservedAtUtc',f.candidate#>>'{evidence,0,fetchedAtUtc}',
    'modelFactsUri',f.candidate#>>'{evidence,0,verifiedUri}',
    'contextWindowTokens',(f.candidate#>>'{publicDocumentationClaims,contextWindowTokens}')::integer,
    'maxOutputTokens',(f.candidate#>>'{publicDocumentationClaims,maxOutputTokens}')::integer,
    'inputUsdPerMillionTokens',f.candidate#>>'{publicDocumentationClaims,inputUsdPerMillionTokens}',
    'outputUsdPerMillionTokens',f.candidate#>>'{publicDocumentationClaims,outputUsdPerMillionTokens}',
    'endpointFactsCandidateId',e.id,'endpointFactsObservationId',e.candidate#>>'{evidence,observationId}',
    'endpointFactsObservedAtUtc',e.candidate#>>'{evidence,fetchedAtUtc}',
    'endpointUrl',e.candidate#>>'{operation,endpointUrl}') order by m.model_id), '[]'::jsonb)
    into v_models
    from private.byok_credential_models m
    join lateral (select c.* from public.registry_groq_model_facts_candidates c
      where c.model_id=m.model_id and c.candidate->>'providerKey'='groq'
        and c.candidate->>'modelId'=m.model_id
        and c.candidate->>'disposition'='candidate_only_no_route_authority'
        and c.candidate#>>'{evidence,0,verifiedUri}'='https://console.groq.com/docs/model/'||m.model_id
        and c.candidate#>>'{publicDocumentationClaims,inputUsdPerMillionTokens}' ~ '^[0-9]+([.][0-9]{1,12})?$'
        and c.candidate#>>'{publicDocumentationClaims,outputUsdPerMillionTokens}' ~ '^[0-9]+([.][0-9]{1,12})?$'
        and c.created_at>=statement_timestamp()-interval '6 hours'
      order by c.created_at desc limit 1) f on true
    join lateral (select c.* from public.registry_groq_endpoint_facts_candidates c
      where c.candidate->>'providerKey'='groq'
        and c.candidate#>>'{operation,endpointUrl}'='https://api.groq.com/openai/v1/chat/completions'
        and c.candidate#>>'{operation,method}'='POST'
        and (c.candidate#>>'{operation,returnedTokenUsage}')::boolean
        and c.created_at>=statement_timestamp()-interval '6 hours'
      order by c.created_at desc limit 1) e on true
   where m.workspace_id=p_workspace_id and m.credential_handle_id=p_credential_handle_id
     and m.lifecycle='active' and m.observed_at>=statement_timestamp()-interval '7 days'
     and exists(select 1 from private.byok_route_approval_requests r
       where r.workspace_id=p_workspace_id and r.requester_id=p_actor_id
         and r.credential_handle_id=p_credential_handle_id and r.credential_epoch=v_handle.epoch
         and r.provider_key='groq' and r.model_id=m.model_id);
  return jsonb_build_object('schemaVersion',1,'credentialHandleId',p_credential_handle_id,
    'providerKey','groq','providerVerifiedAtUtc',v_handle.provider_verified_at,'models',v_models,
    'interpretation','owner-selected demo routes with fresh public model and API evidence; route is demo-scoped and does not alter the production registry');
end
$$;

create function private.fail_demo_model_execution_v2(
  p_actor_id uuid,p_workspace_id uuid,p_run_id uuid,p_run_token text,p_error_code text,p_raw jsonb,p_amplified jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run private.demo_model_execution_runs%rowtype;
  v_raw_model text; v_raw_output text; v_raw_input integer; v_raw_completion integer; v_raw_latency integer;
  v_amp_model text; v_amp_output text; v_amp_input integer; v_amp_completion integer; v_amp_latency integer;
begin
  if p_actor_id is null or p_workspace_id is null or p_run_id is null or p_run_token is null
     or p_run_token !~ '^[0-9a-f]{64}$' or p_error_code is null or p_error_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'DEMO_EXECUTION_FAILURE_INVALID' using errcode='P0001';
  end if;
  select * into v_run from private.demo_model_execution_runs r where r.run_id=p_run_id
    and r.workspace_id=p_workspace_id and r.owner_id=p_actor_id for update;
  if not found or v_run.status <> 'running' or v_run.token_digest <>
    encode(extensions.digest(convert_to(p_run_token,'UTF8'),'sha256'),'hex') then
    raise exception 'DEMO_EXECUTION_RUN_UNAVAILABLE' using errcode='P0001';
  end if;
  if p_raw is not null then
    v_raw_model:=p_raw->>'modelId'; v_raw_output:=p_raw->>'output';
    v_raw_input:=(p_raw->>'inputTokens')::integer; v_raw_completion:=(p_raw->>'outputTokens')::integer;
    v_raw_latency:=(p_raw->>'latencyMs')::integer;
    if v_raw_model is null or length(v_raw_model)>256 or v_raw_output is null or octet_length(v_raw_output)>65536
       or v_raw_input not between 0 and 131072 or v_raw_completion not between 0 and 768
       or v_raw_latency not between 0 and 120000 then raise exception 'DEMO_EXECUTION_FAILURE_INVALID' using errcode='P0001'; end if;
  end if;
  if p_amplified is not null then
    v_amp_model:=p_amplified->>'modelId'; v_amp_output:=p_amplified->>'output';
    v_amp_input:=(p_amplified->>'inputTokens')::integer; v_amp_completion:=(p_amplified->>'outputTokens')::integer;
    v_amp_latency:=(p_amplified->>'latencyMs')::integer;
    if v_amp_model is null or length(v_amp_model)>256 or v_amp_output is null or octet_length(v_amp_output)>65536
       or v_amp_input not between 0 and 131072 or v_amp_completion not between 0 and 768
       or v_amp_latency not between 0 and 120000 then raise exception 'DEMO_EXECUTION_FAILURE_INVALID' using errcode='P0001'; end if;
  end if;
  update private.demo_model_execution_runs set status='failed',error_code=p_error_code,
    raw_model_id=v_raw_model,raw_output=v_raw_output,raw_input_tokens=v_raw_input,raw_output_tokens=v_raw_completion,
    raw_latency_ms=v_raw_latency,raw_estimated_cost_usd=case when p_raw is null then null else
      round((v_raw_input*v_run.input_usd_per_million+v_raw_completion*v_run.output_usd_per_million)/1000000,12) end,
    amplified_model_id=v_amp_model,amplified_output=v_amp_output,amplified_input_tokens=v_amp_input,
    amplified_output_tokens=v_amp_completion,amplified_latency_ms=v_amp_latency,
    amplified_estimated_cost_usd=case when p_amplified is null then null else
      round((v_amp_input*v_run.input_usd_per_million+v_amp_completion*v_run.output_usd_per_million)/1000000,12) end,
    token_digest=encode(extensions.digest(convert_to(p_run_token||':consumed','UTF8'),'sha256'),'hex'),
    completed_at=clock_timestamp() where run_id=p_run_id;
  return jsonb_build_object('schemaVersion',1,'runId',p_run_id,'status','failed','errorCode',p_error_code);
end
$$;

alter function private.list_demo_model_options_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
alter function private.fail_demo_model_execution_v2(uuid,uuid,uuid,text,text,jsonb,jsonb) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.list_demo_model_options_v1(uuid,uuid,uuid) from public,anon,authenticated,noitra_worker,noitra_registry_operator;
grant execute on function private.list_demo_model_options_v1(uuid,uuid,uuid) to noitra_web;
revoke all on function private.fail_demo_model_execution_v2(uuid,uuid,uuid,text,text,jsonb,jsonb) from public,anon,authenticated,noitra_worker;
grant execute on function private.fail_demo_model_execution_v2(uuid,uuid,uuid,text,text,jsonb,jsonb) to noitra_web;
reset role;
insert into supabase_migrations.schema_migrations(version,statements,name)
values('20261207000009',null,'demo_model_options_and_partial_usage');
commit;
