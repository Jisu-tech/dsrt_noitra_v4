-- Parsed provider inventories remain review candidates. This migration grants
-- no model identity, route, capability, endpoint, tariff, or inference authority.
begin;

create table public.registry_model_inventory_candidates (
 id uuid primary key default gen_random_uuid(),
 sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
 scan_fence bigint not null check(scan_fence>0),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 source_manifest_id uuid not null references public.registry_source_manifests(id) on delete restrict,
 source_scope_digest text not null check(source_scope_digest ~ '^[0-9a-f]{64}$'),
 model_id text not null check(length(model_id) between 1 and 512 and model_id !~ '[[:cntrl:][:space:]]'),
 parser_revision text not null check(parser_revision ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 candidate jsonb not null check(jsonb_typeof(candidate)='object'),
 candidate_digest text not null check(candidate_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 unique(sync_job_id,scan_fence,provider_id,source_manifest_id,model_id),
 foreign key(provider_id,source_manifest_id)
  references public.registry_source_manifests(provider_id,id) on delete restrict
);

create index registry_model_inventory_candidates_review
 on public.registry_model_inventory_candidates(provider_id,created_at,model_id);
create trigger registry_model_inventory_candidates_append_only
 before update or delete on public.registry_model_inventory_candidates
 for each row execute function private.reject_append_only_change();
alter table public.registry_model_inventory_candidates enable row level security;
revoke all on public.registry_model_inventory_candidates from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher,noitra_registry_operator;
create function private.registry_model_candidate_scan_complete_v1(p_job_id uuid,p_fence bigint)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.registry_scan_completions c
  where c.sync_job_id=p_job_id and c.scan_fence=p_fence)
$$;
create policy registry_model_inventory_candidates_completed_scan_read
 on public.registry_model_inventory_candidates for select to noitra_registry_operator
 using (private.registry_model_candidate_scan_complete_v1(sync_job_id,scan_fence));
grant select on public.registry_model_inventory_candidates to noitra_registry_operator;

create function private.record_registry_model_inventory_candidates_v1(
 p_job_id uuid,p_lease_owner uuid,p_fence bigint,p_candidates jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_job public.registry_sync_jobs%rowtype;
 v_candidate jsonb;
 v_evidence jsonb;
 v_manifest public.registry_source_manifests%rowtype;
 v_provider_key text;
 v_model_id text;
 v_manifest_id uuid;
 v_digest text;
 v_existing text;
 v_submitted integer;
 v_inserted integer:=0;
 v_replayed integer:=0;
 v_evidence_count integer;
begin
 if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence<1
  or p_candidates is null or jsonb_typeof(p_candidates)<>'array'
  or jsonb_array_length(p_candidates) not between 1 and 100 then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 v_submitted:=jsonb_array_length(p_candidates);
 if exists(select 1 from jsonb_array_elements(p_candidates) as candidate_items(candidate)
   group by candidate->>'sourceManifestId',candidate->>'modelId' having count(*)>1) then
  raise exception 'REGISTRY_CANDIDATE_BATCH_DUPLICATE' using errcode='P0001';
 end if;
 select * into v_job from public.registry_sync_jobs j where j.id=p_job_id and j.state='leased'
  and j.lease_owner=p_lease_owner and j.fence=p_fence and j.lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;

 for v_candidate in select candidate from jsonb_array_elements(p_candidates) as candidate_items(candidate) loop
  if jsonb_typeof(v_candidate)<>'object' or
   (select count(*) from jsonb_object_keys(v_candidate))<>11 or
   exists(select 1 from jsonb_object_keys(v_candidate) k where k not in
    ('schemaVersion','providerKey','sourceManifestId','sourceKey','sourceScopeDigest','parserRevision','modelId','displayName','lifecycle','evidence','disposition')) or
   v_candidate->>'schemaVersion'<>'1' or v_candidate->>'disposition'<>'candidate_only' or
   coalesce(v_candidate->>'providerKey','') !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' or
   coalesce(v_candidate->>'sourceManifestId','') !~* '^[0-9a-f-]{36}$' or
   coalesce(v_candidate->>'sourceKey','') !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' or
   coalesce(v_candidate->>'sourceScopeDigest','') !~ '^[0-9a-f]{64}$' or
   coalesce(v_candidate->>'parserRevision','') !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' or
   coalesce(v_candidate->>'modelId','')='' or length(v_candidate->>'modelId')>512 or
   (v_candidate->>'modelId') ~ '[[:cntrl:][:space:]]' or
   coalesce(v_candidate->>'displayName','')='' or length(v_candidate->>'displayName')>256 or
   (v_candidate->>'displayName') ~ '[[:cntrl:]]' or
   coalesce(v_candidate->>'lifecycle','') not in ('active','deprecated','retired','unknown') or
   jsonb_typeof(v_candidate->'evidence')<>'array' or jsonb_array_length(v_candidate->'evidence') not between 1 and 8 then
   raise exception 'REGISTRY_CANDIDATE_INVALID' using errcode='P0001';
  end if;
  v_manifest_id:=(v_candidate->>'sourceManifestId')::uuid;
  v_model_id:=v_candidate->>'modelId';
  select * into v_manifest from public.registry_source_manifests m where m.id=v_manifest_id
   and m.provider_id=v_job.provider_id and m.source_key=v_candidate->>'sourceKey'
   and m.coverage_scope_digest=v_job.source_scope_digest and m.approval_state='approved'
   and m.credential_role is null and m.response_schema_revision=v_candidate->>'parserRevision';
  if not found or v_candidate->>'sourceScopeDigest'<>v_manifest.coverage_scope_digest then
   raise exception 'REGISTRY_CANDIDATE_MANIFEST_MISMATCH' using errcode='P0001';
  end if;
  select p.provider_key into v_provider_key from public.registry_providers p where p.id=v_job.provider_id;
  if not found or v_candidate->>'providerKey'<>v_provider_key then
   raise exception 'REGISTRY_CANDIDATE_PROVIDER_MISMATCH' using errcode='P0001';
  end if;
  v_evidence_count:=jsonb_array_length(v_candidate->'evidence');
  if exists(select 1 from jsonb_array_elements(v_candidate->'evidence') as evidence_items(evidence)
    where jsonb_typeof(evidence)<>'object' or (select count(*) from jsonb_object_keys(evidence))<>4
     or exists(select 1 from jsonb_object_keys(evidence) as evidence_keys(key)
       where key not in ('observationId','responseDigest','verifiedUri','fetchedAtUtc'))
     or coalesce(evidence->>'observationId','') !~* '^[0-9a-f-]{36}$'
     or coalesce(evidence->>'responseDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(evidence->>'verifiedUri','') !~ '^https://[^/?#@]+/[^?#]*$'
     or coalesce(evidence->>'fetchedAtUtc','') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$') then
   raise exception 'REGISTRY_CANDIDATE_EVIDENCE_INVALID' using errcode='P0001';
  end if;
  if (select count(distinct evidence->>'observationId') from jsonb_array_elements(v_candidate->'evidence') as evidence_items(evidence))<>v_evidence_count then
   raise exception 'REGISTRY_CANDIDATE_EVIDENCE_INVALID' using errcode='P0001';
  end if;
  if exists(select 1 from jsonb_array_elements(v_candidate->'evidence') as evidence_items(evidence)
    where not exists(select 1 from public.registry_staging_pages sp
      join public.registry_observations o on o.id=sp.observation_id
      where sp.sync_job_id=p_job_id and sp.fence=p_fence and sp.source_manifest_id=v_manifest_id
       and sp.observation_id=(evidence->>'observationId')::uuid and sp.response_digest=evidence->>'responseDigest'
       and o.provider_id=v_job.provider_id and o.source_manifest_id=v_manifest_id
       and o.source_key=v_manifest.source_key and o.scope_digest=v_manifest.coverage_scope_digest
       and o.captured_payload_digest=evidence->>'responseDigest' and o.verified_uri=evidence->>'verifiedUri'
       and o.fetched_at=(evidence->>'fetchedAtUtc')::timestamptz)) then
   raise exception 'REGISTRY_CANDIDATE_EVIDENCE_UNBOUND' using errcode='P0001';
  end if;

  v_digest:=encode(extensions.digest(convert_to(v_candidate::text,'UTF8'),'sha256'),'hex');
  select c.candidate_digest into v_existing from public.registry_model_inventory_candidates c
   where c.sync_job_id=p_job_id and c.scan_fence=p_fence and c.provider_id=v_job.provider_id
    and c.source_manifest_id=v_manifest_id and c.model_id=v_model_id;
  if found then
   if v_existing<>v_digest then raise exception 'REGISTRY_CANDIDATE_CONFLICT' using errcode='P0001'; end if;
   v_replayed:=v_replayed+1;
  else
   insert into public.registry_model_inventory_candidates(sync_job_id,scan_fence,provider_id,source_manifest_id,
    source_scope_digest,model_id,parser_revision,candidate,candidate_digest)
   values(p_job_id,p_fence,v_job.provider_id,v_manifest_id,v_job.source_scope_digest,v_model_id,
    v_manifest.response_schema_revision,v_candidate,v_digest);
   v_inserted:=v_inserted+1;
  end if;
 end loop;
 return jsonb_build_object('schemaVersion',1,'syncJobId',p_job_id,'scanFence',p_fence::text,
  'submitted',v_submitted,'inserted',v_inserted,'replayed',v_replayed);
end $$;

grant select,insert on public.registry_model_inventory_candidates to noitra_rpc_owner;
alter function private.registry_model_candidate_scan_complete_v1(uuid,bigint) owner to noitra_rpc_owner;
alter function private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.registry_model_candidate_scan_complete_v1(uuid,bigint)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher;
grant execute on function private.registry_model_candidate_scan_complete_v1(uuid,bigint) to noitra_registry_operator,noitra_rpc_owner,postgres;
revoke all on function private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)
 from public,anon,authenticated,noitra_web,noitra_registry_operator,noitra_registry_publisher;
grant execute on function private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)
 to noitra_registry_scanner,noitra_worker,postgres;
commit;
