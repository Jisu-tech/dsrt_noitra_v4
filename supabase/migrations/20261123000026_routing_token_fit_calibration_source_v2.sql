-- Read exact-profile, content-free calibration under the active routing lease.
-- This RPC does not send the candidate request to any provider.
begin;

grant select on private.routing_jobs, private.execution_token_fit_calibration_samples,
  private.execution_token_fit_calibration_policies to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.workspaces,
  public.memberships to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_routing_token_fit_calibration_v2(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_lease_fence bigint,
  p_profile_body jsonb,
  p_canonical_profile_body bytea,
  p_profile_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.routing_jobs%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_profile jsonb := p_profile_body;
  v_sample_count integer;
  v_payload_bytes bigint;
  v_observations jsonb;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null or p_lease_fence is null or p_lease_fence < 1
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
    raise exception 'INVALID_ROUTING_TOKEN_FIT_SOURCE_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now then
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'routing') then
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= v_now then
    raise exception 'ROUTING_TOKEN_FIT_POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  with ranked as (
    select s.observation_id,s.observation_body,s.observation_canonical_body,s.observation_digest,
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
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  v_result := jsonb_build_object(
    'schemaVersion',1,'workerId',p_worker,'workspaceId',p_workspace_id,
    'routingJobId',p_routing_job_id,'leaseFence',p_lease_fence::text,
    'profileBody',v_profile,'profileDigest',p_profile_digest,
    'policyBody',v_policy.policy_body,'policyDigest',v_policy.policy_digest,
    'policyCanonicalBodyDigest',v_policy.canonical_body_digest,
    'sampleCount',v_sample_count,'observations',v_observations);
  if octet_length(convert_to(v_result::text,'UTF8')) > 5242880 then
    raise exception 'ROUTING_TOKEN_FIT_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  return v_result;
end
$$;

alter function private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)
  owner to noitra_rpc_owner;
revoke all on function private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)
  to noitra_worker;
reset role;
commit;
