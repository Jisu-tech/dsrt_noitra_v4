-- Persist exact Groq Chat Completions API-reference facts as scan-bound candidates.
-- This evidence is review-only and grants no endpoint approval or model-send authority.
begin;

create table public.registry_groq_endpoint_facts_candidates (
  id uuid primary key default gen_random_uuid(),
  sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
  scan_fence bigint not null check (scan_fence > 0),
  provider_id uuid not null references public.registry_providers(id) on delete restrict,
  source_manifest_id uuid not null references public.registry_source_manifests(id) on delete restrict,
  source_scope_digest text not null check (source_scope_digest ~ '^[0-9a-f]{64}$'),
  candidate jsonb not null check (jsonb_typeof(candidate) = 'object'
    and octet_length(convert_to(candidate::text, 'UTF8')) <= 16384),
  candidate_digest text not null check (candidate_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  unique (sync_job_id, scan_fence, provider_id, source_manifest_id),
  foreign key (provider_id, source_manifest_id)
    references public.registry_source_manifests(provider_id, id) on delete restrict
);
create index registry_groq_endpoint_facts_review
  on public.registry_groq_endpoint_facts_candidates(provider_id, created_at desc);
create trigger registry_groq_endpoint_facts_append_only before update or delete
  on public.registry_groq_endpoint_facts_candidates for each row execute function private.reject_append_only_change();
alter table public.registry_groq_endpoint_facts_candidates enable row level security;
revoke all on public.registry_groq_endpoint_facts_candidates
  from public, anon, authenticated, noitra_web, noitra_worker,
       noitra_registry_scanner, noitra_registry_publisher, noitra_registry_operator;
grant select, insert on public.registry_groq_endpoint_facts_candidates to noitra_rpc_owner;

create function private.registry_groq_endpoint_facts_scan_complete_v1(p_job_id uuid, p_fence bigint)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.registry_scan_completions c
    where c.sync_job_id = p_job_id and c.scan_fence = p_fence)
$$;
alter function private.registry_groq_endpoint_facts_scan_complete_v1(uuid, bigint) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.registry_groq_endpoint_facts_scan_complete_v1(uuid, bigint)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner,
       noitra_registry_publisher, noitra_registry_operator;
grant execute on function private.registry_groq_endpoint_facts_scan_complete_v1(uuid, bigint)
  to noitra_registry_operator, postgres;
reset role;
create policy registry_groq_endpoint_facts_completed_scan_read
  on public.registry_groq_endpoint_facts_candidates for select to noitra_registry_operator
  using (private.registry_groq_endpoint_facts_scan_complete_v1(sync_job_id, scan_fence));
grant select on public.registry_groq_endpoint_facts_candidates to noitra_registry_operator;

create function private.valid_registry_groq_endpoint_facts_candidate_v1(p_candidate jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select p_candidate is not null
    and jsonb_typeof(p_candidate) = 'object'
    and (select count(*) from jsonb_object_keys(p_candidate)) = 9
    and not exists(select 1 from jsonb_object_keys(p_candidate) k where k not in
      ('schemaVersion','providerKey','sourceManifestId','sourceKey','sourceScopeDigest','parserRevision','operation','evidence','disposition'))
    and p_candidate->>'schemaVersion' = '1' and p_candidate->>'providerKey' = 'groq'
    and p_candidate->>'sourceKey' = 'groq.public-api-reference'
    and p_candidate->>'parserRevision' = 'groq.api-reference.html.v1'
    and p_candidate->>'disposition' = 'candidate_only_no_route_authority'
    and coalesce(p_candidate->>'sourceManifestId','') ~* '^[0-9a-f-]{36}$'
    and coalesce(p_candidate->>'sourceScopeDigest','') ~ '^[0-9a-f]{64}$'
    and jsonb_typeof(p_candidate->'operation') = 'object'
    and (select count(*) from jsonb_object_keys(p_candidate->'operation')) = 8
    and p_candidate->'operation'->>'method' = 'POST'
    and p_candidate->'operation'->>'endpointUrl' = 'https://api.groq.com/openai/v1/chat/completions'
    and p_candidate->'operation'->>'path' = '/openai/v1/chat/completions'
    and not exists(select 1 from jsonb_object_keys(p_candidate->'operation') k where k not in
      ('method','endpointUrl','path','requiredModelField','requestMessagesField','nonStreamingJsonResponse','returnedModelIdentity','returnedTokenUsage'))
    and p_candidate->'operation'->>'requiredModelField' = 'model'
    and p_candidate->'operation'->>'requestMessagesField' = 'messages'
    and p_candidate->'operation'->>'nonStreamingJsonResponse' = 'true'
    and p_candidate->'operation'->>'returnedModelIdentity' = 'true'
    and p_candidate->'operation'->>'returnedTokenUsage' = 'true'
    and jsonb_typeof(p_candidate->'evidence') = 'object'
    and (select count(*) from jsonb_object_keys(p_candidate->'evidence')) = 4
    and not exists(select 1 from jsonb_object_keys(p_candidate->'evidence') k where k not in
      ('observationId','responseDigest','verifiedUri','fetchedAtUtc'))
    and coalesce(p_candidate->'evidence'->>'observationId','') ~* '^[0-9a-f-]{36}$'
    and coalesce(p_candidate->'evidence'->>'responseDigest','') ~ '^[0-9a-f]{64}$'
    and p_candidate->'evidence'->>'verifiedUri' = 'https://console.groq.com/docs/api-reference'
    and coalesce(p_candidate->'evidence'->>'fetchedAtUtc','') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$'
$$;

create function private.record_registry_groq_endpoint_facts_candidates_v1(
  p_job_id uuid, p_lease_owner uuid, p_fence bigint, p_candidates jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.registry_sync_jobs%rowtype;
  v_candidate jsonb;
  v_manifest_id uuid;
  v_manifest public.registry_source_manifests%rowtype;
  v_existing text;
  v_digest text;
  v_inserted integer := 0;
  v_replayed integer := 0;
begin
  if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence < 1
    or p_candidates is null or jsonb_typeof(p_candidates) <> 'array' or jsonb_array_length(p_candidates) <> 1 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from public.registry_sync_jobs j where j.id = p_job_id and j.state = 'leased'
    and j.lease_owner = p_lease_owner and j.fence = p_fence and j.lease_until > clock_timestamp() for update;
  if not found then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;

  v_candidate := p_candidates->0;
  if not private.valid_registry_groq_endpoint_facts_candidate_v1(v_candidate) then
    raise exception 'REGISTRY_GROQ_ENDPOINT_FACT_INVALID' using errcode = 'P0001';
  end if;
  v_manifest_id := (v_candidate->>'sourceManifestId')::uuid;
  select * into v_manifest from public.registry_source_manifests m where m.id = v_manifest_id
    and m.provider_id = v_job.provider_id for share;
  if not found or v_job.source_scope_digest <> v_manifest.coverage_scope_digest
    or v_manifest.approval_state <> 'approved' or v_manifest.credential_role is not null
    or v_manifest.host <> 'console.groq.com' or v_manifest.source_key <> 'groq.public-api-reference'
    or v_manifest.response_schema_revision <> 'groq.api-reference.html.v1' or v_manifest.max_pages <> 1
    or v_manifest.paths <> array['/docs/api-reference']
    or v_candidate->>'sourceScopeDigest' <> v_manifest.coverage_scope_digest
    or not exists(select 1 from public.registry_providers p where p.id = v_job.provider_id and p.provider_key = 'groq') then
    raise exception 'REGISTRY_GROQ_ENDPOINT_SOURCE_MISMATCH' using errcode = 'P0001';
  end if;
  if not exists(select 1 from jsonb_array_elements(jsonb_build_array(v_candidate->'evidence')) e(value)
    join public.registry_staging_pages sp on sp.sync_job_id = p_job_id and sp.fence = p_fence
      and sp.source_manifest_id = v_manifest_id and sp.observation_id = (e.value->>'observationId')::uuid
      and sp.response_digest = e.value->>'responseDigest'
    join public.registry_observations o on o.id = sp.observation_id and o.provider_id = v_job.provider_id
      and o.source_manifest_id = v_manifest_id and o.source_key = v_manifest.source_key
      and o.scope_digest = v_manifest.coverage_scope_digest
      and o.captured_payload_digest = e.value->>'responseDigest'
      and o.verified_uri = e.value->>'verifiedUri'
      and o.fetched_at = (e.value->>'fetchedAtUtc')::timestamptz) then
    raise exception 'REGISTRY_GROQ_ENDPOINT_EVIDENCE_UNBOUND' using errcode = 'P0001';
  end if;

  v_digest := encode(extensions.digest(convert_to(v_candidate::text, 'UTF8'), 'sha256'), 'hex');
  select candidate_digest into v_existing from public.registry_groq_endpoint_facts_candidates c
    where c.sync_job_id = p_job_id and c.scan_fence = p_fence and c.provider_id = v_job.provider_id
      and c.source_manifest_id = v_manifest_id;
  if found then
    if v_existing <> v_digest then raise exception 'REGISTRY_GROQ_ENDPOINT_FACT_CONFLICT' using errcode = 'P0001'; end if;
    v_replayed := 1;
  else
    insert into public.registry_groq_endpoint_facts_candidates(
      sync_job_id, scan_fence, provider_id, source_manifest_id, source_scope_digest, candidate, candidate_digest)
    values(p_job_id, p_fence, v_job.provider_id, v_manifest_id, v_job.source_scope_digest, v_candidate, v_digest);
    v_inserted := 1;
  end if;
  return jsonb_build_object('schemaVersion',1,'syncJobId',p_job_id,'scanFence',p_fence::text,
    'submitted',1,'inserted',v_inserted,'replayed',v_replayed);
end
$$;

alter function private.valid_registry_groq_endpoint_facts_candidate_v1(jsonb) owner to noitra_rpc_owner;
alter function private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.valid_registry_groq_endpoint_facts_candidate_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner,
       noitra_registry_publisher, noitra_registry_operator;
grant execute on function private.valid_registry_groq_endpoint_facts_candidate_v1(jsonb) to postgres, noitra_rpc_owner;
revoke all on function private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)
  from public, anon, authenticated, noitra_registry_scanner, noitra_registry_publisher,
       noitra_registry_operator;
grant execute on function private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)
  to noitra_worker, postgres;
reset role;
commit;
