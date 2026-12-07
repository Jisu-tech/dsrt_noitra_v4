-- OpenRouter catalog facts are durable, source-bound review candidates only.
-- They do not create deployments, capabilities, tariffs, routes, or send authority.
begin;

create table public.registry_openrouter_route_fact_candidates (
  id uuid primary key default gen_random_uuid(),
  sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
  scan_fence bigint not null check (scan_fence > 0),
  provider_id uuid not null references public.registry_providers(id) on delete restrict,
  source_manifest_id uuid not null references public.registry_source_manifests(id) on delete restrict,
  source_scope_digest text not null check (source_scope_digest ~ '^[0-9a-f]{64}$'),
  model_id text not null check (length(model_id) between 1 and 512 and model_id !~ '[[:cntrl:][:space:]]'),
  candidate jsonb not null check (jsonb_typeof(candidate) = 'object'
    and octet_length(convert_to(candidate::text, 'UTF8')) <= 32768),
  candidate_digest text not null check (candidate_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  unique (sync_job_id, scan_fence, provider_id, source_manifest_id, model_id),
  foreign key (provider_id, source_manifest_id)
    references public.registry_source_manifests(provider_id, id) on delete restrict
);

create index registry_openrouter_route_fact_candidates_review
  on public.registry_openrouter_route_fact_candidates(provider_id, created_at, model_id);
create trigger registry_openrouter_route_fact_candidates_append_only
  before update or delete on public.registry_openrouter_route_fact_candidates
  for each row execute function private.reject_append_only_change();
alter table public.registry_openrouter_route_fact_candidates enable row level security;
revoke all on public.registry_openrouter_route_fact_candidates
  from public, anon, authenticated, noitra_web, noitra_worker,
       noitra_registry_scanner, noitra_registry_publisher, noitra_registry_operator;
grant select, insert on public.registry_openrouter_route_fact_candidates to noitra_rpc_owner;

create function private.registry_openrouter_route_facts_scan_complete_v1(p_job_id uuid, p_fence bigint)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.registry_scan_completions c
    where c.sync_job_id = p_job_id and c.scan_fence = p_fence)
$$;
create policy registry_openrouter_route_facts_completed_scan_read
  on public.registry_openrouter_route_fact_candidates for select to noitra_registry_operator
  using (private.registry_openrouter_route_facts_scan_complete_v1(sync_job_id, scan_fence));
grant select on public.registry_openrouter_route_fact_candidates to noitra_registry_operator;

create function private.valid_registry_openrouter_route_fact_candidate_v1(p_candidate jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_facts jsonb;
  v_evidence jsonb;
  v_item jsonb;
  v_key text;
  v_value jsonb;
begin
  if p_candidate is null or jsonb_typeof(p_candidate) <> 'object'
     or (select count(*) from jsonb_object_keys(p_candidate)) <> 11
     or exists(select 1 from jsonb_object_keys(p_candidate) k where k not in
       ('schemaVersion','providerKey','sourceManifestId','sourceKey','sourceScopeDigest','parserRevision',
        'modelId','displayName','facts','evidence','disposition'))
     or p_candidate->>'schemaVersion' <> '1' or p_candidate->>'providerKey' <> 'openrouter'
     or p_candidate->>'sourceKey' <> 'openrouter.public-route-facts'
     or p_candidate->>'parserRevision' <> 'openrouter.route-facts.v1'
     or p_candidate->>'disposition' <> 'candidate_only_no_route_authority'
     or coalesce(p_candidate->>'sourceManifestId','') !~* '^[0-9a-f-]{36}$'
     or coalesce(p_candidate->>'sourceScopeDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(p_candidate->>'modelId','') = '' or length(p_candidate->>'modelId') > 512
     or (p_candidate->>'modelId') ~ '[[:cntrl:][:space:]]'
     or coalesce(p_candidate->>'displayName','') = '' or length(p_candidate->>'displayName') > 256
     or (p_candidate->>'displayName') ~ '[[:cntrl:]]' then
    return false;
  end if;

  v_facts := p_candidate->'facts';
  if jsonb_typeof(v_facts) <> 'object' or (select count(*) from jsonb_object_keys(v_facts)) <> 10
     or exists(select 1 from jsonb_object_keys(v_facts) k where k not in
       ('providerContextLengthTokens','topProviderContextLengthTokens','topProviderMaxCompletionTokens',
        'inputModalities','outputModalities','rawPricingValues','supportedParameters','endpointPaths',
        'tokenizer','topProviderModerated')) then
    return false;
  end if;

  foreach v_key in array array['providerContextLengthTokens','topProviderContextLengthTokens','topProviderMaxCompletionTokens'] loop
    v_value := v_facts->v_key;
    if jsonb_typeof(v_value) not in ('null','number')
       or (jsonb_typeof(v_value) = 'number' and (v_value::text !~ '^[1-9][0-9]{0,7}$' or (v_value::text)::bigint > 10000000)) then
      return false;
    end if;
  end loop;
  foreach v_key in array array['inputModalities','outputModalities','supportedParameters','endpointPaths'] loop
    v_value := v_facts->v_key;
    if jsonb_typeof(v_value) not in ('null','array') then return false; end if;
    if jsonb_typeof(v_value) = 'array' and jsonb_array_length(v_value) > 256 then return false; end if;
    if jsonb_typeof(v_value) = 'array' then
      for v_item in select value from jsonb_array_elements(v_value) as item(value) loop
        if jsonb_typeof(v_item) <> 'string' or length(v_item#>>'{}') not between 1 and 128
           or (v_item#>>'{}') ~ '[[:cntrl:]]' then return false; end if;
      end loop;
    end if;
  end loop;
  if jsonb_typeof(v_facts->'rawPricingValues') not in ('null','object') then return false; end if;
  if jsonb_typeof(v_facts->'rawPricingValues') = 'object' then
    if (select count(*) from jsonb_object_keys(v_facts->'rawPricingValues')) > 64 then return false; end if;
    for v_key, v_value in select key, value from jsonb_each(v_facts->'rawPricingValues') as price(key, value) loop
      if v_key !~ '^[a-z][a-z0-9._:-]{0,63}$' or jsonb_typeof(v_value) <> 'string'
         or v_value#>>'{}' !~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' or length(v_value#>>'{}') > 64 then return false; end if;
    end loop;
  end if;
  if jsonb_typeof(v_facts->'tokenizer') not in ('null','string')
     or (jsonb_typeof(v_facts->'tokenizer') = 'string' and length(v_facts->>'tokenizer') not between 1 and 128)
     or jsonb_typeof(v_facts->'topProviderModerated') not in ('null','boolean') then return false; end if;

  v_evidence := p_candidate->'evidence';
  if jsonb_typeof(v_evidence) <> 'array' or jsonb_array_length(v_evidence) <> 1 then return false; end if;
  for v_item in select value from jsonb_array_elements(v_evidence) as evidence(value) loop
    if jsonb_typeof(v_item) <> 'object' or (select count(*) from jsonb_object_keys(v_item)) <> 4
       or exists(select 1 from jsonb_object_keys(v_item) k where k not in ('observationId','responseDigest','verifiedUri','fetchedAtUtc'))
       or coalesce(v_item->>'observationId','') !~* '^[0-9a-f-]{36}$'
       or coalesce(v_item->>'responseDigest','') !~ '^[0-9a-f]{64}$'
       or coalesce(v_item->>'verifiedUri','') !~ '^https://openrouter\.ai/api/v1/models$'
       or coalesce(v_item->>'fetchedAtUtc','') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$' then
      return false;
    end if;
  end loop;
  return true;
exception when others then
  return false;
end
$$;

create function private.record_registry_openrouter_route_fact_candidates_v1(
  p_job_id uuid, p_lease_owner uuid, p_fence bigint, p_candidates jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.registry_sync_jobs%rowtype;
  v_manifest public.registry_source_manifests%rowtype;
  v_candidate jsonb;
  v_model_id text;
  v_manifest_id uuid;
  v_existing text;
  v_digest text;
  v_submitted integer;
  v_inserted integer := 0;
  v_replayed integer := 0;
begin
  if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence < 1
     or p_candidates is null or jsonb_typeof(p_candidates) <> 'array'
     or jsonb_array_length(p_candidates) not between 1 and 100 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  v_submitted := jsonb_array_length(p_candidates);
  if exists(select 1 from jsonb_array_elements(p_candidates) item(candidate)
      group by candidate->>'sourceManifestId', candidate->>'modelId' having count(*) > 1) then
    raise exception 'REGISTRY_ROUTE_FACT_DUPLICATE' using errcode = 'P0001';
  end if;
  select * into v_job from public.registry_sync_jobs j where j.id = p_job_id and j.state = 'leased'
    and j.lease_owner = p_lease_owner and j.fence = p_fence and j.lease_until > clock_timestamp() for update;
  if not found then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;

  for v_candidate in select candidate from jsonb_array_elements(p_candidates) item(candidate) loop
    if not private.valid_registry_openrouter_route_fact_candidate_v1(v_candidate) then
      raise exception 'REGISTRY_ROUTE_FACT_INVALID' using errcode = 'P0001';
    end if;
    v_manifest_id := (v_candidate->>'sourceManifestId')::uuid;
    v_model_id := v_candidate->>'modelId';
    select * into v_manifest from public.registry_source_manifests m
      where m.id = v_manifest_id and m.provider_id = v_job.provider_id
        and m.source_key = 'openrouter.public-route-facts'
        and m.coverage_scope_digest = v_job.source_scope_digest
        and m.approval_state = 'approved' and m.credential_role is null
        and m.response_schema_revision = 'openrouter.route-facts.v1'
        and m.host = 'openrouter.ai' and m.paths = array['/api/v1/models']::text[]
        and m.pagination = '{"kind":"none"}'::jsonb and m.max_pages = 1 and m.max_decoded_bytes <= 5242880;
    if not found or v_candidate->>'sourceScopeDigest' <> v_manifest.coverage_scope_digest then
      raise exception 'REGISTRY_ROUTE_FACT_MANIFEST_MISMATCH' using errcode = 'P0001';
    end if;
    if not exists(select 1 from public.registry_providers p where p.id = v_job.provider_id and p.provider_key = 'openrouter') then
      raise exception 'REGISTRY_ROUTE_FACT_PROVIDER_MISMATCH' using errcode = 'P0001';
    end if;
    if not exists(select 1 from jsonb_array_elements(v_candidate->'evidence') evidence(value)
      join public.registry_staging_pages sp on sp.sync_job_id = p_job_id and sp.fence = p_fence
        and sp.source_manifest_id = v_manifest_id and sp.observation_id = (evidence.value->>'observationId')::uuid
        and sp.response_digest = evidence.value->>'responseDigest'
      join public.registry_observations o on o.id = sp.observation_id and o.provider_id = v_job.provider_id
        and o.source_manifest_id = v_manifest_id and o.source_key = v_manifest.source_key
        and o.scope_digest = v_manifest.coverage_scope_digest
        and o.captured_payload_digest = evidence.value->>'responseDigest'
        and o.verified_uri = evidence.value->>'verifiedUri'
        and o.fetched_at = (evidence.value->>'fetchedAtUtc')::timestamptz
      where jsonb_array_length(v_candidate->'evidence') = 1) then
      raise exception 'REGISTRY_ROUTE_FACT_EVIDENCE_UNBOUND' using errcode = 'P0001';
    end if;

    v_digest := encode(extensions.digest(convert_to(v_candidate::text, 'UTF8'), 'sha256'), 'hex');
    select candidate_digest into v_existing from public.registry_openrouter_route_fact_candidates c
      where c.sync_job_id = p_job_id and c.scan_fence = p_fence and c.provider_id = v_job.provider_id
        and c.source_manifest_id = v_manifest_id and c.model_id = v_model_id;
    if found then
      if v_existing <> v_digest then raise exception 'REGISTRY_ROUTE_FACT_CONFLICT' using errcode = 'P0001'; end if;
      v_replayed := v_replayed + 1;
    else
      insert into public.registry_openrouter_route_fact_candidates(
        sync_job_id, scan_fence, provider_id, source_manifest_id, source_scope_digest, model_id, candidate, candidate_digest)
      values(p_job_id, p_fence, v_job.provider_id, v_manifest_id, v_job.source_scope_digest, v_model_id, v_candidate, v_digest);
      v_inserted := v_inserted + 1;
    end if;
  end loop;
  return jsonb_build_object('schemaVersion', 1, 'syncJobId', p_job_id, 'scanFence', p_fence::text,
    'submitted', v_submitted, 'inserted', v_inserted, 'replayed', v_replayed);
end
$$;

alter function private.registry_openrouter_route_facts_scan_complete_v1(uuid, bigint) owner to noitra_rpc_owner;
alter function private.valid_registry_openrouter_route_fact_candidate_v1(jsonb) owner to noitra_rpc_owner;
alter function private.record_registry_openrouter_route_fact_candidates_v1(uuid, uuid, bigint, jsonb) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.registry_openrouter_route_facts_scan_complete_v1(uuid, bigint)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner, noitra_registry_publisher;
grant execute on function private.registry_openrouter_route_facts_scan_complete_v1(uuid, bigint)
  to noitra_registry_operator, noitra_rpc_owner, postgres;
revoke all on function private.valid_registry_openrouter_route_fact_candidate_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner, noitra_registry_publisher, noitra_registry_operator;
grant execute on function private.valid_registry_openrouter_route_fact_candidate_v1(jsonb) to noitra_rpc_owner, postgres;
revoke all on function private.record_registry_openrouter_route_fact_candidates_v1(uuid, uuid, bigint, jsonb)
  from public, anon, authenticated, noitra_web, noitra_registry_operator, noitra_registry_publisher;
grant execute on function private.record_registry_openrouter_route_fact_candidates_v1(uuid, uuid, bigint, jsonb)
  to noitra_registry_scanner, noitra_worker, postgres;
reset role;

commit;
