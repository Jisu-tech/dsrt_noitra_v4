-- Publish immutable per-profile token-fit policy and read content-free,
-- recent calibration observations under the active execution lease.
begin;

grant select on private.execution_node_jobs, private.execution_token_fit_calibration_samples to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.workspaces,
  public.memberships, public.route_bound_nodes, public.route_binding_invalidation_events to noitra_rpc_owner;

set local role noitra_rpc_owner;

create table private.execution_token_fit_calibration_policies (
  workspace_id uuid not null,
  profile_digest text not null check (profile_digest ~ '^[0-9a-f]{64}$'),
  policy_revision_id uuid not null,
  policy_revision text not null check (policy_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  policy_digest text not null check (policy_digest ~ '^[0-9a-f]{64}$'),
  canonical_body_digest text not null check (canonical_body_digest ~ '^[0-9a-f]{64}$'),
  policy_body jsonb not null check (jsonb_typeof(policy_body) = 'object'
    and octet_length(convert_to(policy_body::text,'UTF8')) <= 16384),
  canonical_policy_body bytea not null check (octet_length(canonical_policy_body) between 1 and 16384),
  published_by uuid not null,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, profile_digest, policy_revision_id),
  unique (workspace_id, profile_digest, policy_revision),
  check (convert_from(canonical_policy_body,'UTF8')::jsonb = policy_body),
  check (encode(extensions.digest(canonical_policy_body,'sha256'),'hex') = canonical_body_digest),
  check (policy_body->>'schemaVersion' = '1'
    and policy_body->>'policyRevisionId' = policy_revision_id::text
    and policy_body->>'policyRevision' = policy_revision
    and policy_body->>'digest' = policy_digest
    and policy_body ?& array['schemaVersion','policyRevisionId','policyRevision','minimumSampleCount',
      'maximumObservationAgeMs','safetyMarginTokens','safetyMarginPpm','validUntilUtc','digest']
    and policy_body - array['schemaVersion','policyRevisionId','policyRevision','minimumSampleCount',
      'maximumObservationAgeMs','safetyMarginTokens','safetyMarginPpm','validUntilUtc','digest']::text[] = '{}'::jsonb)
);
create index execution_token_fit_policy_latest
  on private.execution_token_fit_calibration_policies(workspace_id,profile_digest,created_at desc,policy_revision_id desc);
create trigger execution_token_fit_calibration_policies_append_only
  before update or delete on private.execution_token_fit_calibration_policies
  for each row execute function private.reject_append_only_change();
alter table private.execution_token_fit_calibration_policies enable row level security;
revoke all on private.execution_token_fit_calibration_policies
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert on private.execution_token_fit_calibration_policies to noitra_rpc_owner;

create function private.publish_execution_token_fit_calibration_policy_v2(
  p_workspace_id uuid,
  p_profile_digest text,
  p_policy_body jsonb,
  p_policy_digest text,
  p_canonical_policy_body bytea,
  p_canonical_body_digest text,
  p_actor_id uuid,
  p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_existing private.execution_token_fit_calibration_policies%rowtype;
  v_policy_revision_id uuid;
  v_policy_revision text;
  v_min_samples numeric;
  v_max_age numeric;
  v_margin_tokens numeric;
  v_margin_ppm numeric;
  v_valid_until timestamptz;
begin
  if p_workspace_id is null or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or p_policy_body is null or jsonb_typeof(p_policy_body) is distinct from 'object'
     or p_policy_body ?& array['schemaVersion','policyRevisionId','policyRevision','minimumSampleCount',
       'maximumObservationAgeMs','safetyMarginTokens','safetyMarginPpm','validUntilUtc','digest'] is not true
     or p_policy_body - array['schemaVersion','policyRevisionId','policyRevision','minimumSampleCount',
       'maximumObservationAgeMs','safetyMarginTokens','safetyMarginPpm','validUntilUtc','digest']::text[] <> '{}'::jsonb
     or p_policy_body->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_policy_body->'policyRevisionId') is distinct from 'string'
     or coalesce(p_policy_body->>'policyRevisionId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     or coalesce(p_policy_body->>'policyRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or jsonb_typeof(p_policy_body->'minimumSampleCount') is distinct from 'number'
     or jsonb_typeof(p_policy_body->'maximumObservationAgeMs') is distinct from 'number'
     or jsonb_typeof(p_policy_body->'safetyMarginTokens') is distinct from 'number'
     or jsonb_typeof(p_policy_body->'safetyMarginPpm') is distinct from 'number'
     or jsonb_typeof(p_policy_body->'validUntilUtc') is distinct from 'string'
     or p_policy_body->>'minimumSampleCount' !~ '^(8|[1-9][0-9]{1,4})$'
     or p_policy_body->>'maximumObservationAgeMs' !~ '^[1-9][0-9]{0,10}$'
     or p_policy_body->>'safetyMarginTokens' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_policy_body->>'safetyMarginPpm' !~ '^(0|[1-9][0-9]{0,7})$'
     or p_policy_body->>'digest' is distinct from p_policy_digest
     or p_policy_digest is null or p_policy_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_policy_body is null or octet_length(p_canonical_policy_body) not between 1 and 16384
     or convert_from(p_canonical_policy_body,'UTF8')::jsonb is distinct from p_policy_body
     or p_canonical_body_digest is null or p_canonical_body_digest !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(p_canonical_policy_body,'sha256'),'hex') is distinct from p_canonical_body_digest
     or p_actor_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_EXECUTION_TOKEN_FIT_POLICY' using errcode = 'P0001';
  end if;

  v_policy_revision_id := (p_policy_body->>'policyRevisionId')::uuid;
  v_policy_revision := p_policy_body->>'policyRevision';
  v_min_samples := (p_policy_body->>'minimumSampleCount')::numeric;
  v_max_age := (p_policy_body->>'maximumObservationAgeMs')::numeric;
  v_margin_tokens := (p_policy_body->>'safetyMarginTokens')::numeric;
  v_margin_ppm := (p_policy_body->>'safetyMarginPpm')::numeric;
  v_valid_until := (p_policy_body->>'validUntilUtc')::timestamptz;
  if v_min_samples not between 8 and 20000 or v_max_age > 31536000000
     or v_margin_tokens > 2147483647 or v_margin_ppm > 10000000
     or not pg_catalog.isfinite(v_valid_until) or v_valid_until <= v_now then
    raise exception 'INVALID_EXECUTION_TOKEN_FIT_POLICY_BOUNDS' using errcode = '23514';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'execution-token-fit-policy:' || p_workspace_id::text || ':' || p_profile_digest,0));
  select * into v_existing from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_profile_digest
     and p.policy_revision_id = v_policy_revision_id;
  if found then
    if v_existing.policy_digest = p_policy_digest and v_existing.canonical_body_digest = p_canonical_body_digest
       and v_existing.policy_body = p_policy_body and v_existing.canonical_policy_body = p_canonical_policy_body
       and v_existing.published_by = p_actor_id and v_existing.reason_code = p_reason_code then
      return jsonb_build_object('schemaVersion',1,'workspaceId',p_workspace_id,'profileDigest',p_profile_digest,
        'policyRevisionId',v_policy_revision_id,'policyDigest',p_policy_digest,'replayed',true);
    end if;
    raise exception 'EXECUTION_TOKEN_FIT_POLICY_CONFLICT' using errcode = '23514';
  end if;
  insert into private.execution_token_fit_calibration_policies(
    workspace_id,profile_digest,policy_revision_id,policy_revision,policy_digest,canonical_body_digest,
    policy_body,canonical_policy_body,published_by,reason_code)
  values (p_workspace_id,p_profile_digest,v_policy_revision_id,v_policy_revision,p_policy_digest,
    p_canonical_body_digest,p_policy_body,p_canonical_policy_body,p_actor_id,p_reason_code);
  return jsonb_build_object('schemaVersion',1,'workspaceId',p_workspace_id,'profileDigest',p_profile_digest,
    'policyRevisionId',v_policy_revision_id,'policyDigest',p_policy_digest,'replayed',false);
end
$$;

create function private.read_execution_token_fit_calibration_v2(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_profile_body jsonb,
  p_canonical_profile_body bytea,
  p_profile_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_profile jsonb := p_profile_body;
  v_sample_count integer;
  v_payload_bytes bigint;
  v_observations jsonb;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1
     or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(v_profile) is distinct from 'object'
     or v_profile - array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
       'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
       'modalityProfileDigest']::text[] <> '{}'::jsonb
     or v_profile ?& array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface',
       'routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityKinds',
       'modalityProfileDigest'] is not true
     or v_profile->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(v_profile->'providerId') is distinct from 'string'
     or jsonb_typeof(v_profile->'requestedModelId') is distinct from 'string'
     or jsonb_typeof(v_profile->'modelRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'apiSurface') is distinct from 'string'
     or jsonb_typeof(v_profile->'routeRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'adapterRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'serializerRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'tokenizerRevision') is distinct from 'string'
     or jsonb_typeof(v_profile->'modalityKinds') is distinct from 'array'
     or jsonb_typeof(v_profile->'modalityProfileDigest') is distinct from 'string'
     or p_canonical_profile_body is null or octet_length(p_canonical_profile_body) not between 1 and 8192
     or convert_from(p_canonical_profile_body,'UTF8')::jsonb is distinct from v_profile
     or encode(extensions.digest(p_canonical_profile_body,'sha256'),'hex') is distinct from p_profile_digest
     or v_profile->>'providerId' is null
     or v_profile->>'providerId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_profile->>'requestedModelId' is null or length(v_profile->>'requestedModelId') not between 1 and 512
     or v_profile->>'requestedModelId' !~ '^[^[:cntrl:]]+$'
     or v_profile->>'modelRevision' is null or v_profile->>'modelRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'apiSurface' is null
     or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','anthropic_messages_sse_v1')
     or v_profile->>'routeRevision' is null or v_profile->>'routeRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'adapterRevision' is null or v_profile->>'adapterRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or v_profile->>'tokenizerRevision' is null or v_profile->>'tokenizerRevision' !~ '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'
     or v_profile->>'serializerRevision' is distinct from 'noitra-provider-request-json-c14n-v1'
     or v_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or v_profile->>'modalityProfileDigest' is distinct from encode(extensions.digest(
       convert_to('{"modalityKinds":["text"],"schemaVersion":1}','UTF8'),'sha256'),'hex')
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' not like 'tiktoken-1.0.22:%:model_mapped_tiktoken'))
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then
    raise exception 'INVALID_EXECUTION_TOKEN_FIT_SOURCE_REQUEST' using errcode = 'P0001';
  end if;
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id for share;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_LEASE_LOST' using errcode = 'P0001';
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
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id;
  if not found or v_node.execution_kind <> 'model' then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_ROUTE_UNAVAILABLE' using errcode = '23514';
  end if;
  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if v_profile->>'routeRevision' is distinct from v_node.route_revision
     or v_profile->>'adapterRevision' is distinct from v_node.bound_node->>'adapterRevision'
     or v_profile->>'modelRevision' is distinct from v_node.deployment_revision_id::text then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_PROFILE_MISMATCH' using errcode = '23514';
  end if;

  with ranked as (
    select s.observation_id,s.observation_body,s.observation_canonical_body,s.observation_digest,
      s.created_at,
      row_number() over (order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc) as sample_rank,
      sum(octet_length(s.observation_canonical_body)) over (
        order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc
      ) as cumulative_bytes
    from private.execution_token_fit_calibration_samples s
    where s.workspace_id = p_workspace_id and s.profile_digest = p_profile_digest
      and s.created_at >= v_now - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz > v_now
        - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz <= v_now
  ), bounded as (
    select * from ranked where sample_rank <= 20000 and cumulative_bytes <= 5242880
  )
  select count(*)::integer,coalesce(sum(octet_length(observation_canonical_body)),0)::bigint,
    coalesce(jsonb_agg(jsonb_build_object('observationId',observation_id,'observationBody',observation_body,
      'observationDigest',observation_digest)
      order by (observation_body->>'observedAtUtc')::timestamptz desc,observation_id desc),'[]'::jsonb)
    into v_sample_count,v_payload_bytes,v_observations from bounded;
  if v_sample_count > 20000 or v_payload_bytes > 5242880 then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  v_result := jsonb_build_object(
    'schemaVersion',1,
    'workerId',p_worker,
    'workspaceId',p_workspace_id,
    'executionJobId',p_execution_job_id,
    'leaseFence',p_lease_fence::text,
    'profileBody',v_profile,
    'profileDigest',p_profile_digest,
    'policyBody',v_policy.policy_body,
    'policyDigest',v_policy.policy_digest,
    'policyCanonicalBodyDigest',v_policy.canonical_body_digest,
    'sampleCount',v_sample_count,
    'observations',v_observations
  );
  if octet_length(convert_to(v_result::text,'UTF8')) > 5242880 then
    raise exception 'EXECUTION_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  return v_result;
end
$$;

alter function private.publish_execution_token_fit_calibration_policy_v2(uuid,text,jsonb,text,bytea,text,uuid,text)
  owner to noitra_rpc_owner;
alter function private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)
  owner to noitra_rpc_owner;
revoke all on function private.publish_execution_token_fit_calibration_policy_v2(uuid,text,jsonb,text,bytea,text,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.publish_execution_token_fit_calibration_policy_v2(uuid,text,jsonb,text,bytea,text,uuid,text)
  to noitra_registry_operator;
grant execute on function private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)
  to noitra_worker;

reset role;
commit;
