begin;

do $$
begin
  if current_setting('server_version_num')::integer < 170000
     or to_regclass('vault.decrypted_secrets') is null
     or to_regclass('public.registry_groq_model_facts_candidates') is null
     or to_regclass('public.registry_groq_endpoint_facts_candidates') is null then
    raise exception 'DEMO_EXECUTION_PREREQUISITES_UNAVAILABLE';
  end if;
end
$$;

create table private.demo_model_execution_runs (
  run_id uuid primary key,
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  owner_id uuid not null,
  credential_handle_id uuid not null,
  credential_epoch bigint not null check (credential_epoch > 0),
  provider_key text not null check (provider_key = 'groq'),
  model_id text not null,
  request_digest text not null check (request_digest ~ '^[0-9a-f]{64}$'),
  idempotency_key uuid not null,
  model_facts_candidate_id uuid not null,
  endpoint_facts_candidate_id uuid not null,
  model_facts_observation_id uuid not null,
  endpoint_facts_observation_id uuid not null,
  input_usd_per_million numeric(18,12) not null check (input_usd_per_million >= 0),
  output_usd_per_million numeric(18,12) not null check (output_usd_per_million >= 0),
  status text not null check (status in ('running','succeeded','failed')),
  execution_mode text check (execution_mode in ('work','war')),
  raw_model_id text,
  raw_output text check (raw_output is null or octet_length(raw_output) <= 65536),
  raw_input_tokens integer check (raw_input_tokens between 0 and 131072),
  raw_output_tokens integer check (raw_output_tokens between 0 and 768),
  raw_latency_ms integer check (raw_latency_ms between 0 and 120000),
  raw_estimated_cost_usd numeric(18,12) check (raw_estimated_cost_usd >= 0),
  amplified_model_id text,
  amplified_output text check (amplified_output is null or octet_length(amplified_output) <= 65536),
  amplified_input_tokens integer check (amplified_input_tokens between 0 and 131072),
  amplified_output_tokens integer check (amplified_output_tokens between 0 and 768),
  amplified_latency_ms integer check (amplified_latency_ms between 0 and 120000),
  amplified_estimated_cost_usd numeric(18,12) check (amplified_estimated_cost_usd >= 0),
  error_code text check (error_code is null or error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  token_digest text not null check (token_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  unique (workspace_id, idempotency_key),
  foreign key (workspace_id, credential_handle_id) references public.credential_handles(workspace_id,id) on delete restrict,
  foreign key (workspace_id, owner_id) references public.memberships(workspace_id,user_id) on delete restrict,
  check ((status = 'running' and completed_at is null) or (status <> 'running' and completed_at is not null)),
  check ((status = 'failed' and error_code is not null) or (status <> 'failed' and error_code is null)),
  check (execution_mode is distinct from 'war' or (raw_output is not null and raw_model_id is not null
    and raw_input_tokens is not null and raw_output_tokens is not null and raw_latency_ms is not null
    and raw_estimated_cost_usd is not null)),
  check (status <> 'succeeded' or (execution_mode is not null and amplified_output is not null
    and amplified_model_id is not null and amplified_input_tokens is not null
    and amplified_output_tokens is not null and amplified_latency_ms is not null
    and amplified_estimated_cost_usd is not null))
);

alter table private.demo_model_execution_runs enable row level security;
revoke all on private.demo_model_execution_runs from public, anon, authenticated, noitra_web, noitra_worker;
grant select (id, created_at) on public.credential_handles to noitra_rpc_owner;
grant select (workspace_id, credential_handle_id, model_id, lifecycle, observed_at) on private.byok_credential_models to noitra_rpc_owner;
grant select on public.registry_groq_model_facts_candidates, public.registry_groq_endpoint_facts_candidates to noitra_rpc_owner;
grant select, insert, update on private.demo_model_execution_runs to noitra_rpc_owner;
grant select on vault.decrypted_secrets to noitra_rpc_owner;

create function private.begin_demo_model_execution_v1(
  p_actor_id uuid,
  p_workspace_id uuid,
  p_credential_handle_id uuid,
  p_model_id text,
  p_request_digest text,
  p_idempotency_key uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_handle record;
  v_model record;
  v_endpoint record;
  v_secret text;
  v_run_id uuid := gen_random_uuid();
  v_run_token text := encode(extensions.gen_random_bytes(32), 'hex');
  v_input_price numeric;
  v_output_price numeric;
begin
  if p_actor_id is null or p_workspace_id is null or p_credential_handle_id is null
     or p_idempotency_key is null or p_model_id is null
     or p_model_id !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$'
     or p_request_digest is null or p_request_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'DEMO_EXECUTION_REQUEST_INVALID' using errcode = 'P0001';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'noitra:demo-execution:' || p_actor_id::text || ':' || p_workspace_id::text, 0));
  select m.role into v_role from public.memberships m join public.workspaces w
    on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id and m.state = 'active';
  if v_role is distinct from 'owner' then
    raise exception 'DEMO_EXECUTION_OWNER_REQUIRED' using errcode = 'P0001';
  end if;
  select h.id,h.owner_id,h.provider_id,h.epoch,h.state,h.allowed_data_classes,h.provider_verified_at,h.secret_ref
    into v_handle from public.credential_handles h
   where h.workspace_id = p_workspace_id and h.id = p_credential_handle_id
   for share;
  if not found or v_handle.owner_id <> p_actor_id or v_handle.provider_id <> 'groq'
     or v_handle.state <> 'active' or v_handle.provider_verified_at is null
     or v_handle.provider_verified_at < statement_timestamp() - interval '7 days'
     or not ('workspace_private' = any(v_handle.allowed_data_classes))
     or v_handle.secret_ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    raise exception 'DEMO_EXECUTION_CREDENTIAL_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if not exists(select 1 from private.byok_route_approval_requests r
    where r.workspace_id=p_workspace_id and r.requester_id=p_actor_id
      and r.credential_handle_id=p_credential_handle_id and r.credential_epoch=v_handle.epoch
      and r.provider_key='groq' and r.model_id=p_model_id) then
    raise exception 'DEMO_EXECUTION_MODEL_NOT_OWNER_SELECTED' using errcode = 'P0001';
  end if;
  select m.model_id,m.lifecycle,m.observed_at into v_model
    from private.byok_credential_models m
   where m.workspace_id = p_workspace_id and m.credential_handle_id = p_credential_handle_id
     and m.model_id = p_model_id and m.lifecycle = 'active'
     and m.observed_at >= statement_timestamp() - interval '7 days';
  if not found then raise exception 'DEMO_EXECUTION_MODEL_NOT_ACCOUNT_LISTED' using errcode = 'P0001'; end if;

  select c.id,c.candidate,c.created_at into v_model
    from public.registry_groq_model_facts_candidates c
   where c.model_id = p_model_id
     and c.candidate->>'providerKey' = 'groq'
     and c.candidate->>'modelId' = p_model_id
     and c.candidate->>'disposition' = 'candidate_only_no_route_authority'
     and c.created_at >= statement_timestamp() - interval '6 hours'
   order by c.created_at desc limit 1;
  if not found then raise exception 'DEMO_EXECUTION_MODEL_EVIDENCE_STALE' using errcode = 'P0001'; end if;
  if v_model.candidate#>>'{evidence,0,verifiedUri}' is distinct from
       'https://console.groq.com/docs/model/openai/gpt-oss-20b'
     or v_model.candidate#>>'{evidence,0,observationId}' !~* '^[0-9a-f-]{36}$' then
    raise exception 'DEMO_EXECUTION_MODEL_EVIDENCE_STALE' using errcode = 'P0001';
  end if;
  v_input_price := (v_model.candidate#>>'{publicDocumentationClaims,inputUsdPerMillionTokens}')::numeric;
  v_output_price := (v_model.candidate#>>'{publicDocumentationClaims,outputUsdPerMillionTokens}')::numeric;
  if v_input_price is null or v_output_price is null or v_input_price < 0 or v_output_price < 0 then
    raise exception 'DEMO_EXECUTION_TARIFF_EVIDENCE_INVALID' using errcode = 'P0001';
  end if;
  select c.id,c.candidate into v_endpoint
    from public.registry_groq_endpoint_facts_candidates c
   where c.candidate->>'providerKey' = 'groq'
     and c.created_at >= statement_timestamp() - interval '6 hours'
     and c.candidate#>>'{operation,endpointUrl}' = 'https://api.groq.com/openai/v1/chat/completions'
     and c.candidate#>>'{operation,method}' = 'POST'
     and (c.candidate#>>'{operation,returnedTokenUsage}')::boolean
   order by c.created_at desc limit 1;
  if not found then raise exception 'DEMO_EXECUTION_ENDPOINT_EVIDENCE_STALE' using errcode = 'P0001'; end if;
  if (select count(*) from private.demo_model_execution_runs r where r.owner_id = p_actor_id
      and r.workspace_id = p_workspace_id and r.created_at >= statement_timestamp() - interval '1 hour') >= 10
    or exists(select 1 from private.demo_model_execution_runs r where r.owner_id = p_actor_id
      and r.workspace_id = p_workspace_id and r.status = 'running'
      and r.created_at >= statement_timestamp() - interval '2 minutes') then
    raise exception 'DEMO_EXECUTION_RATE_LIMITED' using errcode = 'P0001';
  end if;
  select s.decrypted_secret into v_secret from vault.decrypted_secrets s where s.id = v_handle.secret_ref::uuid;
  if not found or v_secret is null or length(v_secret) not between 16 and 16384 or v_secret ~ '[[:space:][:cntrl:]]' then
    raise exception 'DEMO_EXECUTION_CREDENTIAL_UNAVAILABLE' using errcode = 'P0001';
  end if;
  insert into private.demo_model_execution_runs(run_id,workspace_id,owner_id,credential_handle_id,credential_epoch,
    provider_key,model_id,request_digest,idempotency_key,model_facts_candidate_id,endpoint_facts_candidate_id,
    model_facts_observation_id,endpoint_facts_observation_id,input_usd_per_million,output_usd_per_million,
    status,token_digest)
  values(v_run_id,p_workspace_id,p_actor_id,p_credential_handle_id,v_handle.epoch,'groq',p_model_id,p_request_digest,
    p_idempotency_key,v_model.id,v_endpoint.id,(v_model.candidate#>>'{evidence,0,observationId}')::uuid,
    (v_endpoint.candidate#>>'{evidence,observationId}')::uuid,v_input_price,v_output_price,'running',
    encode(extensions.digest(convert_to(v_run_token,'UTF8'),'sha256'),'hex'));
  return jsonb_build_object('schemaVersion',1,'runId',v_run_id,'runToken',v_run_token,'providerKey','groq',
    'modelId',p_model_id,'endpointUrl','https://api.groq.com/openai/v1/chat/completions',
    'inputUsdPerMillionTokens',v_input_price::text,'outputUsdPerMillionTokens',v_output_price::text,
    'modelFactsObservationId',v_model.candidate#>>'{evidence,0,observationId}',
    'endpointFactsObservationId',v_endpoint.candidate#>>'{evidence,observationId}',
    'maxInputBytes',8192,'maxOutputTokens',768,'maximumProviderCalls',2,'bearerToken',v_secret);
end
$$;

create function private.finish_demo_model_execution_v1(
  p_actor_id uuid, p_workspace_id uuid, p_run_id uuid, p_run_token text,
  p_mode text, p_raw jsonb, p_amplified jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run private.demo_model_execution_runs%rowtype;
  v_token_digest text;
  v_raw_model text;
  v_raw_output text;
  v_raw_input integer;
  v_raw_completion integer;
  v_raw_latency integer;
  v_amp_model text;
  v_amp_output text;
  v_amp_input integer;
  v_amp_completion integer;
  v_amp_latency integer;
  v_raw_cost numeric(18,12);
  v_amp_cost numeric(18,12);
begin
  if p_actor_id is null or p_workspace_id is null or p_run_id is null or p_run_token is null
     or p_run_token !~ '^[0-9a-f]{64}$' or p_mode not in ('work','war')
     or jsonb_typeof(p_amplified) is distinct from 'object'
     or (p_mode = 'war' and jsonb_typeof(p_raw) is distinct from 'object')
     or (p_mode = 'work' and p_raw is not null) then
    raise exception 'DEMO_EXECUTION_RESULT_INVALID' using errcode = 'P0001';
  end if;
  select * into v_run from private.demo_model_execution_runs r
   where r.run_id = p_run_id and r.workspace_id = p_workspace_id and r.owner_id = p_actor_id
   for update;
  if not found or v_run.status <> 'running' or v_run.created_at < statement_timestamp() - interval '2 minutes' then
    raise exception 'DEMO_EXECUTION_RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_token_digest := encode(extensions.digest(convert_to(p_run_token,'UTF8'),'sha256'),'hex');
  if v_token_digest <> v_run.token_digest then raise exception 'DEMO_EXECUTION_RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  v_amp_model := p_amplified->>'modelId'; v_amp_output := p_amplified->>'output';
  v_amp_input := (p_amplified->>'inputTokens')::integer;
  v_amp_completion := (p_amplified->>'outputTokens')::integer;
  v_amp_latency := (p_amplified->>'latencyMs')::integer;
  if v_amp_model is distinct from v_run.model_id or v_amp_output is null or octet_length(v_amp_output) > 65536
     or v_amp_input not between 0 and 131072 or v_amp_completion not between 0 and 768
     or v_amp_latency not between 0 and 120000 then
    raise exception 'DEMO_EXECUTION_RESULT_INVALID' using errcode = 'P0001';
  end if;
  v_amp_cost := round((v_amp_input * v_run.input_usd_per_million + v_amp_completion * v_run.output_usd_per_million) / 1000000, 12);
  if p_mode = 'war' then
    v_raw_model := p_raw->>'modelId'; v_raw_output := p_raw->>'output';
    v_raw_input := (p_raw->>'inputTokens')::integer;
    v_raw_completion := (p_raw->>'outputTokens')::integer;
    v_raw_latency := (p_raw->>'latencyMs')::integer;
    if v_raw_model is distinct from v_run.model_id or v_raw_output is null or octet_length(v_raw_output) > 65536
       or v_raw_input not between 0 and 131072 or v_raw_completion not between 0 and 768
       or v_raw_latency not between 0 and 120000 then
      raise exception 'DEMO_EXECUTION_RESULT_INVALID' using errcode = 'P0001';
    end if;
    v_raw_cost := round((v_raw_input * v_run.input_usd_per_million + v_raw_completion * v_run.output_usd_per_million) / 1000000, 12);
  end if;
  update private.demo_model_execution_runs set status='succeeded',execution_mode=p_mode,
    raw_model_id=v_raw_model,raw_output=v_raw_output,raw_input_tokens=v_raw_input,raw_output_tokens=v_raw_completion,
    raw_latency_ms=v_raw_latency,raw_estimated_cost_usd=v_raw_cost,
    amplified_model_id=v_amp_model,amplified_output=v_amp_output,amplified_input_tokens=v_amp_input,
    amplified_output_tokens=v_amp_completion,amplified_latency_ms=v_amp_latency,amplified_estimated_cost_usd=v_amp_cost,
    token_digest=encode(extensions.digest(convert_to(p_run_token || ':consumed','UTF8'),'sha256'),'hex'),
    completed_at=clock_timestamp()
  where run_id=p_run_id;
  return jsonb_build_object('schemaVersion',1,'runId',p_run_id,'status','succeeded','mode',p_mode,
    'providerKey',v_run.provider_key,'requestedModelId',v_run.model_id,
    'raw',case when p_mode='war' then jsonb_build_object('modelId',v_raw_model,'output',v_raw_output,
      'inputTokens',v_raw_input,'outputTokens',v_raw_completion,'latencyMs',v_raw_latency,'estimatedCostUsd',v_raw_cost::text) else null end,
    'amplified',jsonb_build_object('modelId',v_amp_model,'output',v_amp_output,'inputTokens',v_amp_input,
      'outputTokens',v_amp_completion,'latencyMs',v_amp_latency,'estimatedCostUsd',v_amp_cost::text),
    'totalEstimatedCostUsd',(coalesce(v_raw_cost,0)+v_amp_cost)::text,
    'modelFactsObservationId',v_run.model_facts_observation_id,
    'endpointFactsObservationId',v_run.endpoint_facts_observation_id,
    'costBasis','provider-published per-token prices multiplied by actual provider-reported token usage; estimate, not invoice');
end
$$;

create function private.fail_demo_model_execution_v1(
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
    raise exception 'DEMO_EXECUTION_FAILURE_INVALID' using errcode = 'P0001';
  end if;
  select * into v_run from private.demo_model_execution_runs r where r.run_id=p_run_id
    and r.workspace_id=p_workspace_id and r.owner_id=p_actor_id for update;
  if not found or v_run.status <> 'running' or v_run.token_digest <>
    encode(extensions.digest(convert_to(p_run_token,'UTF8'),'sha256'),'hex') then
    raise exception 'DEMO_EXECUTION_RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if p_raw is not null then
    v_raw_model := p_raw->>'modelId'; v_raw_output := p_raw->>'output';
    v_raw_input := (p_raw->>'inputTokens')::integer; v_raw_completion := (p_raw->>'outputTokens')::integer;
    v_raw_latency := (p_raw->>'latencyMs')::integer;
    if v_raw_model is distinct from v_run.model_id or v_raw_output is null or octet_length(v_raw_output)>65536
       or v_raw_input not between 0 and 131072 or v_raw_completion not between 0 and 768
       or v_raw_latency not between 0 and 120000 then
      raise exception 'DEMO_EXECUTION_FAILURE_INVALID' using errcode='P0001';
    end if;
  end if;
  if p_amplified is not null then
    v_amp_model := p_amplified->>'modelId'; v_amp_output := p_amplified->>'output';
    v_amp_input := (p_amplified->>'inputTokens')::integer; v_amp_completion := (p_amplified->>'outputTokens')::integer;
    v_amp_latency := (p_amplified->>'latencyMs')::integer;
    if v_amp_model is distinct from v_run.model_id or v_amp_output is null or octet_length(v_amp_output)>65536
       or v_amp_input not between 0 and 131072 or v_amp_completion not between 0 and 768
       or v_amp_latency not between 0 and 120000 then
      raise exception 'DEMO_EXECUTION_FAILURE_INVALID' using errcode='P0001';
    end if;
  end if;
  update private.demo_model_execution_runs set status='failed',error_code=p_error_code,
    raw_model_id=v_raw_model,raw_output=v_raw_output,raw_input_tokens=v_raw_input,raw_output_tokens=v_raw_completion,
    raw_latency_ms=v_raw_latency,raw_estimated_cost_usd=case when p_raw is null then null else
      round((v_raw_input*v_run.input_usd_per_million+v_raw_completion*v_run.output_usd_per_million)/1000000,12) end,
    amplified_model_id=v_amp_model,amplified_output=v_amp_output,amplified_input_tokens=v_amp_input,
    amplified_output_tokens=v_amp_completion,amplified_latency_ms=v_amp_latency,
    amplified_estimated_cost_usd=case when p_amplified is null then null else
      round((v_amp_input*v_run.input_usd_per_million+v_amp_completion*v_run.output_usd_per_million)/1000000,12) end,
    token_digest=encode(extensions.digest(convert_to(p_run_token || ':consumed','UTF8'),'sha256'),'hex'),
    completed_at=clock_timestamp() where run_id=p_run_id;
  return jsonb_build_object('schemaVersion',1,'runId',p_run_id,'status','failed','errorCode',p_error_code);
end
$$;

alter function private.begin_demo_model_execution_v1(uuid,uuid,uuid,text,text,uuid) owner to noitra_rpc_owner;
alter function private.finish_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb) owner to noitra_rpc_owner;
alter function private.fail_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.begin_demo_model_execution_v1(uuid,uuid,uuid,text,text,uuid) from public,anon,authenticated,noitra_worker;
revoke all on function private.finish_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb) from public,anon,authenticated,noitra_worker;
revoke all on function private.fail_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb) from public,anon,authenticated,noitra_worker;
grant execute on function private.begin_demo_model_execution_v1(uuid,uuid,uuid,text,text,uuid) to noitra_web;
grant execute on function private.finish_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb) to noitra_web;
grant execute on function private.fail_demo_model_execution_v1(uuid,uuid,uuid,text,text,jsonb,jsonb) to noitra_web;
reset role;
insert into supabase_migrations.schema_migrations(version,statements,name)
values('20261207000008',null,'demo_scoped_model_execution');
commit;
