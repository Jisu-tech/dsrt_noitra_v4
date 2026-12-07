-- Persist content-free paired local/provider token observations for later
-- calibration. Samples never authorize route selection or provider dispatch.
begin;

grant select on private.execution_node_jobs, private.execution_attempts,
  private.execution_attempt_observations to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.workspaces,
  public.memberships, public.route_bindings, public.route_bound_nodes,
  public.route_binding_invalidation_events to noitra_rpc_owner;

set local role noitra_rpc_owner;

create table private.execution_token_fit_calibration_samples (
  workspace_id uuid not null,
  attempt_id uuid not null,
  observation_id uuid not null,
  profile_body jsonb not null check (jsonb_typeof(profile_body) = 'object'
    and octet_length(convert_to(profile_body::text,'UTF8')) <= 8192),
  profile_canonical_body bytea not null check (octet_length(profile_canonical_body) between 1 and 8192),
  profile_digest text not null check (profile_digest ~ '^[0-9a-f]{64}$'),
  observation_body jsonb not null check (jsonb_typeof(observation_body) = 'object'
    and octet_length(convert_to(observation_body::text,'UTF8')) <= 8192),
  observation_canonical_body bytea not null check (octet_length(observation_canonical_body) between 1 and 8192),
  observation_digest text not null check (observation_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, observation_id),
  unique (workspace_id, attempt_id),
  foreign key (workspace_id,attempt_id)
    references private.execution_attempts(workspace_id,attempt_id) on delete restrict,
  check (observation_id = attempt_id),
  check (convert_from(profile_canonical_body,'UTF8')::jsonb = profile_body),
  check (encode(extensions.digest(profile_canonical_body,'sha256'),'hex') = profile_digest),
  check (convert_from(observation_canonical_body,'UTF8')::jsonb = observation_body),
  check (encode(extensions.digest(observation_canonical_body,'sha256'),'hex') = observation_digest),
  check (profile_body->>'schemaVersion' = '1'
    and profile_body->>'modalityProfileDigest' = observation_body->>'modalityProfileDigest'
    and profile_digest = observation_body->>'profileDigest'
    and observation_body->>'attemptId' = attempt_id::text
    and observation_body->>'observationId' = observation_id::text)
);

create index execution_token_fit_samples_profile_time
  on private.execution_token_fit_calibration_samples(workspace_id,profile_digest,created_at,observation_id);
create trigger execution_token_fit_calibration_samples_append_only
  before update or delete on private.execution_token_fit_calibration_samples
  for each row execute function private.reject_append_only_change();
alter table private.execution_token_fit_calibration_samples enable row level security;
revoke all on private.execution_token_fit_calibration_samples
  from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert on private.execution_token_fit_calibration_samples to noitra_rpc_owner;

create function private.record_execution_token_fit_calibration_sample(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_profile_body jsonb,
  p_profile_digest text,
  p_profile_canonical_body bytea,
  p_observation_body jsonb,
  p_observation_digest text,
  p_observation_canonical_body bytea
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_existing private.execution_token_fit_calibration_samples%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_profile jsonb := p_profile_body;
  v_observation jsonb := p_observation_body;
  v_count integer;
  v_bytes bigint;
  v_last_seq integer;
  v_input_tokens numeric;
  v_duplicate_component boolean;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or jsonb_typeof(v_profile) is distinct from 'object'
     or jsonb_typeof(v_observation) is distinct from 'object'
     or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or p_observation_digest is null or p_observation_digest !~ '^[0-9a-f]{64}$'
     or p_profile_canonical_body is null or octet_length(p_profile_canonical_body) not between 1 and 8192
     or p_observation_canonical_body is null or octet_length(p_observation_canonical_body) not between 1 and 8192
     or convert_from(p_profile_canonical_body,'UTF8')::jsonb is distinct from v_profile
     or convert_from(p_observation_canonical_body,'UTF8')::jsonb is distinct from v_observation
     or encode(extensions.digest(p_profile_canonical_body,'sha256'),'hex') is distinct from p_profile_digest
     or encode(extensions.digest(p_observation_canonical_body,'sha256'),'hex') is distinct from p_observation_digest
     or v_profile - array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
          'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
          'modalityProfileDigest']::text[] <> '{}'::jsonb
     or v_profile ?& array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
          'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
          'modalityProfileDigest'] is not true
     or v_observation - array['observationId','attemptId','requestPayloadDigest','sourceDigest','profileDigest',
          'modalityProfileDigest','localInputTokenEstimate','providerReportedInputTokens','observedAtUtc']::text[] <> '{}'::jsonb
     or v_observation ?& array['observationId','attemptId','requestPayloadDigest','sourceDigest','profileDigest',
          'modalityProfileDigest','localInputTokenEstimate','providerReportedInputTokens','observedAtUtc'] is not true
     or v_profile->>'schemaVersion' <> '1'
     or v_profile->>'providerId' is null
     or v_profile->>'providerId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_profile->>'modelRevision' is null
     or v_profile->>'modelRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'requestedModelId' is null or length(v_profile->>'requestedModelId') not between 1 and 512
     or v_profile->>'apiSurface' is null
     or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','anthropic_messages_sse_v1')
     or v_profile->>'routeRevision' is null
     or v_profile->>'routeRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'adapterRevision' is null
     or v_profile->>'adapterRevision' not in ('noitra.openai.chat-completions-sse.v1','noitra.anthropic.messages-sse.v1')
     or v_profile->>'serializerRevision' is null
     or v_profile->>'serializerRevision' <> 'noitra-provider-request-json-c14n-v1'
     or v_profile->>'tokenizerRevision' is null
     or v_profile->>'tokenizerRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'
     or v_profile->>'modalityProfileDigest' is distinct from encode(extensions.digest(
          convert_to('{"modalityKinds":["text"],"schemaVersion":1}','UTF8'),'sha256'),'hex')
     or v_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or v_observation->>'observationId' is distinct from p_attempt_id::text
     or v_observation->>'attemptId' is distinct from p_attempt_id::text
     or v_observation->>'requestPayloadDigest' is null
     or v_observation->>'requestPayloadDigest' !~ '^[0-9a-f]{64}$'
     or v_observation->>'sourceDigest' is null
     or v_observation->>'sourceDigest' !~ '^[0-9a-f]{64}$'
     or v_observation->>'profileDigest' is distinct from p_profile_digest
     or v_observation->>'modalityProfileDigest' is distinct from v_profile->>'modalityProfileDigest'
     or v_observation->>'localInputTokenEstimate' is null
     or v_observation->>'localInputTokenEstimate' !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_observation->>'localInputTokenEstimate')::numeric > 2147483647
     or v_observation->>'providerReportedInputTokens' is null
     or v_observation->>'providerReportedInputTokens' !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_observation->>'providerReportedInputTokens')::numeric > 2147483647
     or v_observation->>'observedAtUtc' is null
     or not pg_catalog.isfinite((v_observation->>'observedAtUtc')::timestamptz)
     or (v_observation->>'observedAtUtc')::timestamptz > v_now then
    raise exception 'INVALID_TOKEN_FIT_CALIBRATION_SAMPLE' using errcode = 'P0001';
  end if;
  if (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1')
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1')
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
        and v_profile->>'tokenizerRevision' not like 'tiktoken-1.0.22:%:model_mapped_tiktoken')
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
        and v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken') then
    raise exception 'TOKEN_FIT_CALIBRATION_PROFILE_UNSUPPORTED' using errcode = '23514';
  end if;

  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now
     or v_job.workspace_id <> p_workspace_id then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for share;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'finished' or v_attempt.finished_at is null
     or v_attempt.request_payload_digest <> v_observation->>'requestPayloadDigest'
     or v_attempt.request_proof_body->>'providerId' <> v_profile->>'providerId'
     or v_attempt.request_proof_body->>'requestedModelId' <> v_profile->>'requestedModelId'
     or v_attempt.request_proof_body->>'deploymentRevisionId' <> v_profile->>'modelRevision'
     or v_attempt.request_proof_body->>'adapterRevision' <> v_profile->>'adapterRevision'
     or v_attempt.request_proof_body->>'requestPayloadDigest' <> v_observation->>'requestPayloadDigest'
     or (v_observation->>'observedAtUtc')::timestamptz < v_attempt.created_at then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_ATTEMPT_MISMATCH' using errcode = '23514';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (
       select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id;
  if not found or v_node.execution_kind <> 'model'
     or v_node.bound_node->>'routeRevision' is distinct from v_profile->>'routeRevision'
     or v_profile->>'providerId' is distinct from v_attempt.request_proof_body->>'providerId'
     or v_attempt.request_proof_body->>'schemaVersion' <> '1'
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1')
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1') then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_ROUTE_MISMATCH' using errcode = '23514';
  end if;

  select count(*)::integer,
         coalesce(sum(octet_length(convert_to(o.metadata::text,'UTF8'))),0)::bigint,
         coalesce(max(o.observation_seq),0)::integer
    into v_count,v_bytes,v_last_seq
    from private.execution_attempt_observations o
   where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id;
  if v_count < 3 or v_count > 20000 or v_bytes > 5242880 or v_last_seq <> v_count
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.observation_seq = 1 and o.frame_kind = 'opened')
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.observation_seq = v_last_seq and o.frame_kind = 'terminal')
     or not exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.frame_kind in ('opened','terminal')
         and o.metadata#>>'{frame,observedModelDigest}' = encode(extensions.digest(
           convert_to(v_attempt.request_proof_body->>'requestedModelId','UTF8'),'sha256'),'hex'))
     or exists (select 1 from private.execution_attempt_observations o
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
         and o.frame_kind in ('opened','terminal')
         and o.metadata#>>'{frame,observedModelDigest}' is not null
         and o.metadata#>>'{frame,observedModelDigest}' <> encode(extensions.digest(
           convert_to(v_attempt.request_proof_body->>'requestedModelId','UTF8'),'sha256'),'hex')) then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_USAGE_UNVERIFIED' using errcode = '23514';
  end if;

  with usage_rows as (
    select o.observation_seq as seq, o.metadata#>>'{frame,aggregation}' as aggregation, q.value
      from private.execution_attempt_observations o
      cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
     where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
       and o.frame_kind = 'usage'
  ), relevant as (
    select seq,aggregation,value,
           value->>'canonicalCategory' as category,
           value->>'scope' as scope,
           value->>'unit' as unit,
           value->>'observationKey' as observation_key,
           (value->>'amount')::numeric as amount
      from usage_rows
     where value->>'scope' = 'request_input' and value->>'unit' = 'token'
  ), totals as (
    select category,scope,unit,
           case when count(*) filter (where aggregation in ('snapshot','final')) > 0 then
             (array_agg(amount order by seq desc) filter (where aggregation in ('snapshot','final')))[1]
           else sum(amount) filter (where aggregation = 'delta') end as amount,
           count(*) filter (where aggregation = 'delta') as delta_count,
           count(*) filter (where aggregation in ('snapshot','final')) as counter_count,
           max(seq) filter (where aggregation = 'delta') as last_delta_seq,
           min(seq) filter (where aggregation in ('snapshot','final')) as first_counter_seq
      from relevant
     group by category,scope,unit
  ), final_components as (
    select * from totals
     where category in ('input_tokens','cached_input_tokens','cache_creation_input_tokens')
       and scope = 'request_input' and unit = 'token'
  )
  select coalesce(sum(amount),0) into v_input_tokens from final_components;
  with usage_rows as (
    select o.observation_seq as seq,o.metadata#>>'{frame,aggregation}' as aggregation,q.value,
           q.value->>'canonicalCategory' as category,q.value->>'scope' as scope,
           q.value->>'unit' as unit,q.value->>'observationKey' as observation_key
      from private.execution_attempt_observations o
      cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
     where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id and o.frame_kind = 'usage'
  ), counter_components as (
    select distinct on (r.category,r.scope,r.unit) r.observation_key from usage_rows r
     where r.scope = 'request_input' and r.unit = 'token' and r.aggregation in ('snapshot','final')
     order by r.category,r.scope,r.unit,r.seq desc
  ), final_components as (
    select r.observation_key from usage_rows r
     where r.scope = 'request_input' and r.unit = 'token' and r.aggregation = 'delta'
       and not exists (select 1 from usage_rows c where c.category = r.category
         and c.scope = r.scope and c.unit = r.unit and c.aggregation in ('snapshot','final'))
    union all
    select observation_key from counter_components
  )
  select count(*) <> count(distinct observation_key) into v_duplicate_component from final_components;
  if v_input_tokens <= 0 or v_input_tokens > 2147483647
     or coalesce(v_duplicate_component,true)
     or exists (select 1 from private.execution_attempt_observations o
       cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
       where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id and o.frame_kind = 'usage'
         and q.value->>'scope' = 'request_input' and q.value->>'unit' = 'token'
         and q.value->>'canonicalCategory' not in ('input_tokens','cached_input_tokens','cache_creation_input_tokens'))
     or exists (select 1 from (
       select category,scope,unit,
              max(seq) filter (where aggregation = 'delta') as last_delta_seq,
              min(seq) filter (where aggregation in ('snapshot','final')) as first_counter_seq
         from (select o.observation_seq as seq,o.metadata#>>'{frame,aggregation}' as aggregation,
                      q.value->>'canonicalCategory' as category,q.value->>'scope' as scope,q.value->>'unit' as unit
                 from private.execution_attempt_observations o
                 cross join lateral jsonb_array_elements(coalesce(o.metadata#>'{frame,categories}','[]'::jsonb)) q(value)
                where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id and o.frame_kind = 'usage') r
        group by category,scope,unit) m
       where last_delta_seq is not null and first_counter_seq is not null and last_delta_seq > first_counter_seq)
     or (v_observation->>'providerReportedInputTokens')::numeric <> v_input_tokens then
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_TOKEN_TOTAL_MISMATCH' using errcode = '23514';
  end if;

  select * into v_existing from private.execution_token_fit_calibration_samples s
   where s.workspace_id = p_workspace_id and s.attempt_id = p_attempt_id;
  if found then
    if v_existing.profile_digest = p_profile_digest and v_existing.observation_digest = p_observation_digest
       and v_existing.profile_canonical_body = p_profile_canonical_body
       and v_existing.observation_canonical_body = p_observation_canonical_body then
      return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'profileDigest',p_profile_digest,
        'observationDigest',p_observation_digest,'replayed',true);
    end if;
    raise exception 'EXECUTION_TOKEN_FIT_SAMPLE_CONFLICT' using errcode = '23514';
  end if;
  insert into private.execution_token_fit_calibration_samples(
    workspace_id,attempt_id,observation_id,profile_body,profile_canonical_body,profile_digest,
    observation_body,observation_canonical_body,observation_digest)
  values (p_workspace_id,p_attempt_id,p_attempt_id,v_profile,p_profile_canonical_body,p_profile_digest,
    v_observation,p_observation_canonical_body,p_observation_digest);
  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'profileDigest',p_profile_digest,
    'observationDigest',p_observation_digest,'replayed',false);
end
$$;

alter function private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)
  owner to noitra_rpc_owner;
revoke all on function private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)
  to noitra_worker;

reset role;
commit;
