-- Lease-fenced read and evidence recording boundary for registry source scans.
-- Raw captured pages remain explicitly unparsed until a versioned source parser runs.
begin;

alter table public.registry_staging_pages alter column item_count drop not null;

create function private.renew_registry_sync_job(p_job_id uuid,p_lease_owner uuid,p_fence bigint,p_lease_ms integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_job public.registry_sync_jobs%rowtype;
begin
 if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence<1 or p_lease_ms is null or p_lease_ms not between 1000 and 120000 then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 update public.registry_sync_jobs set lease_until=clock_timestamp()+p_lease_ms*interval '1 millisecond',updated_at=clock_timestamp()
  where id=p_job_id and state='leased' and lease_owner=p_lease_owner and fence=p_fence and lease_until>clock_timestamp()
  returning * into v_job;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 return jsonb_build_object('schemaVersion',1,'jobId',v_job.id,'leaseOwner',v_job.lease_owner,
  'fence',v_job.fence::text,'leaseUntilUtc',v_job.lease_until);
end $$;

create function private.read_registry_scan_manifests(p_job_id uuid,p_lease_owner uuid,p_fence bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_job public.registry_sync_jobs%rowtype; v_result jsonb;
begin
 if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence<1 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 select * into v_job from public.registry_sync_jobs j where j.id=p_job_id and j.state='leased' and j.lease_owner=p_lease_owner
  and j.fence=p_fence and j.lease_until>clock_timestamp();
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select coalesce(jsonb_agg(jsonb_build_object(
  'schemaVersion',1,'id',m.id,'providerId',m.provider_id,'sourceKey',m.source_key,'revision',m.revision,
  'approvalState',m.approval_state,'host',m.host,'paths',to_jsonb(m.paths),'credentialRole',m.credential_role,
  'responseSchemaRevision',m.response_schema_revision,'coverageScopeDigest',m.coverage_scope_digest,
  'pagination',m.pagination,'requestTimeoutMs',m.request_timeout_ms,'maxPages',m.max_pages,
  'maxDecodedBytes',m.max_decoded_bytes,'manifestDigest',m.manifest_digest
 ) order by m.source_key,m.revision,m.id),'[]'::jsonb) into v_result
 from public.registry_source_manifests m where m.provider_id=v_job.provider_id and m.coverage_scope_digest=v_job.source_scope_digest
  and m.approval_state='approved';
 if jsonb_array_length(v_result)=0 then raise exception 'REGISTRY_SOURCE_NOT_APPROVED' using errcode='P0001'; end if;
 return v_result;
end $$;

create function private.record_registry_capture_page(p_job_id uuid,p_lease_owner uuid,p_fence bigint,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_job public.registry_sync_jobs%rowtype; v_manifest public.registry_source_manifests%rowtype;
 v_observation uuid; v_page_index integer; v_complete boolean; v_coverage_digest text; v_ref text;
 v_provider uuid; v_manifest_id uuid; v_source_key text; v_scope_digest text; v_uri text;
 v_request_cursor text; v_response_digest text; v_next_cursor text; v_schema_revision text;
 v_fetched_at timestamptz; v_bytes integer; v_storage_bucket text; v_storage_key text;
begin
 if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence<1 or p_page is null or jsonb_typeof(p_page)<>'object' then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 if exists(select 1 from jsonb_object_keys(p_page) as keys(key) where key not in (
  'schemaVersion','providerId','sourceManifestId','sourceKey','sourceScopeDigest','pageIndex','verifiedUri',
  'requestCursorDigest','responseDigest','nextCursorDigest','responseSchemaRevision','fetchedAtUtc','decodedByteLength',
  'storageBucket','storageObjectKey','complete','coverageDigest'))
  or (select count(*) from jsonb_object_keys(p_page))<>17 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 if p_page->>'schemaVersion'<>'1' or coalesce(p_page->>'providerId','') !~* '^[0-9a-f-]{36}$'
  or coalesce(p_page->>'sourceManifestId','') !~* '^[0-9a-f-]{36}$'
  or coalesce(p_page->>'sourceKey','') !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
  or coalesce(p_page->>'sourceScopeDigest','') !~ '^[0-9a-f]{64}$'
  or coalesce(p_page->>'responseDigest','') !~ '^[0-9a-f]{64}$'
  or coalesce(p_page->>'responseSchemaRevision','') !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
  or coalesce(p_page->>'verifiedUri','') !~ '^https://[^/?#@]+/[^?#]*$'
  or coalesce(p_page->>'storageBucket','')<>'noitra-registry-evidence'
  or coalesce(p_page->>'storageObjectKey','') !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}/[1-9][0-9]{0,18}/[0-9]{1,2}-[0-9a-f]{64}\.json$'
  or coalesce(p_page->>'fetchedAtUtc','') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
  or coalesce(p_page->>'complete','') not in ('true','false')
  or coalesce(p_page->>'decodedByteLength','') !~ '^[1-9][0-9]{0,6}$'
  or (p_page->>'decodedByteLength')::integer>5242880
  or coalesce(p_page->>'pageIndex','') !~ '^(0|[1-9][0-9]?)$'
  or (p_page->>'pageIndex')::integer>49
  or (p_page->>'requestCursorDigest' is not null and p_page->>'requestCursorDigest' !~ '^[0-9a-f]{64}$')
  or (p_page->>'nextCursorDigest' is not null and p_page->>'nextCursorDigest' !~ '^[0-9a-f]{64}$')
  or (p_page->>'complete'='true' and coalesce(p_page->>'coverageDigest','') !~ '^[0-9a-f]{64}$')
  or (p_page->>'complete'='true' and p_page->>'nextCursorDigest' is not null)
  or (p_page->>'complete'='false' and p_page->>'coverageDigest' is not null) then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 v_provider:=(p_page->>'providerId')::uuid; v_manifest_id:=(p_page->>'sourceManifestId')::uuid;
 v_source_key:=p_page->>'sourceKey'; v_scope_digest:=p_page->>'sourceScopeDigest';
 v_page_index:=(p_page->>'pageIndex')::integer; v_uri:=p_page->>'verifiedUri';
 v_request_cursor:=p_page->>'requestCursorDigest'; v_response_digest:=p_page->>'responseDigest';
 v_next_cursor:=p_page->>'nextCursorDigest'; v_schema_revision:=p_page->>'responseSchemaRevision';
 v_fetched_at:=(p_page->>'fetchedAtUtc')::timestamptz; v_bytes:=(p_page->>'decodedByteLength')::integer;
 v_storage_bucket:=p_page->>'storageBucket'; v_storage_key:=p_page->>'storageObjectKey';
 v_complete:=(p_page->>'complete')::boolean; v_coverage_digest:=p_page->>'coverageDigest';
 v_ref:=v_storage_bucket||'/'||v_storage_key;

 select * into v_job from public.registry_sync_jobs j where j.id=p_job_id and j.provider_id=v_provider
  and j.source_scope_digest=v_scope_digest and j.state='leased' and j.lease_owner=p_lease_owner
  and j.fence=p_fence and j.lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select * into v_manifest from public.registry_source_manifests m where m.id=v_manifest_id and m.provider_id=v_provider
  and m.source_key=v_source_key and m.coverage_scope_digest=v_scope_digest and m.approval_state='approved';
 if not found or v_schema_revision<>v_manifest.response_schema_revision or v_page_index>=v_manifest.max_pages
  or v_bytes>v_manifest.max_decoded_bytes
  or v_storage_key<>v_provider::text||'/'||v_manifest_id::text||'/'||p_job_id::text||'/'||p_fence::text||'/'||v_page_index::text||'-'||v_response_digest||'.json'
  or v_uri not like 'https://'||v_manifest.host||'/%' or not (split_part(v_uri,'?',1)=v_uri)
  or not (v_uri=any(array(select 'https://'||v_manifest.host||x from unnest(v_manifest.paths) x))) then
  raise exception 'REGISTRY_CAPTURE_BINDING_INVALID' using errcode='P0001';
 end if;

 select sp.observation_id into v_observation from public.registry_staging_pages sp
  join public.registry_observations o on o.id=sp.observation_id
  where sp.sync_job_id=p_job_id and sp.fence=p_fence and sp.source_manifest_id=v_manifest_id and sp.page_index=v_page_index;
 if found then
  if exists(select 1 from public.registry_staging_pages sp join public.registry_observations o on o.id=sp.observation_id
    where sp.sync_job_id=p_job_id and sp.fence=p_fence and sp.source_manifest_id=v_manifest_id and sp.page_index=v_page_index
      and sp.response_digest=v_response_digest and sp.request_cursor_digest is not distinct from v_request_cursor
      and sp.next_cursor_digest is not distinct from v_next_cursor and o.private_capture_ref=v_ref) then
   return jsonb_build_object('schemaVersion',1,'observationId',v_observation,'replayed',true);
  end if;
  raise exception 'REGISTRY_CAPTURE_PAGE_CONFLICT' using errcode='P0001';
 end if;

 v_observation:=gen_random_uuid();
 insert into public.registry_observations(id,provider_id,source_manifest_id,source_key,scope_digest,source_type,verified_uri,
  fetched_at,effective_time_precision,effective_from,effective_to,effective_from_date,effective_to_date,effective_time_source_text,
  captured_payload_digest,private_capture_ref,parser_revision,authority,coverage_status,coverage_digest)
 values(v_observation,v_provider,v_manifest_id,v_source_key,v_scope_digest,'inventory',v_uri,v_fetched_at,'unknown',null,null,null,null,null,
  v_response_digest,v_ref,'raw_capture_v1','official_structured',case when v_complete then 'complete' else 'partial' end,v_coverage_digest);
 insert into public.registry_staging_pages(sync_job_id,fence,source_manifest_id,page_index,request_cursor_digest,response_digest,
  observation_id,item_count,next_cursor_digest)
 values(p_job_id,p_fence,v_manifest_id,v_page_index,v_request_cursor,v_response_digest,v_observation,null,v_next_cursor);
 insert into public.registry_source_heads(provider_id,source_scope_digest,last_attempt_observation_id,last_complete_observation_id,
  last_complete_at,status,head_version,updated_at)
 values(v_provider,v_scope_digest,v_observation,case when v_complete then v_observation else null end,
  case when v_complete then clock_timestamp() else null end,case when v_complete then 'fresh' else 'partial' end,1,clock_timestamp())
 on conflict(provider_id,source_scope_digest) do update set last_attempt_observation_id=excluded.last_attempt_observation_id,
  last_complete_observation_id=case when v_complete then excluded.last_complete_observation_id else public.registry_source_heads.last_complete_observation_id end,
  last_complete_at=case when v_complete then excluded.last_complete_at else public.registry_source_heads.last_complete_at end,
  status=case when v_complete then 'fresh' else 'partial' end,head_version=public.registry_source_heads.head_version+1,updated_at=clock_timestamp();
 return jsonb_build_object('schemaVersion',1,'observationId',v_observation,'replayed',false);
end $$;

alter function private.renew_registry_sync_job(uuid,uuid,bigint,integer) owner to noitra_rpc_owner;
alter function private.read_registry_scan_manifests(uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.record_registry_capture_page(uuid,uuid,bigint,jsonb) owner to noitra_rpc_owner;

set local role noitra_rpc_owner;
revoke all on function private.renew_registry_sync_job(uuid,uuid,bigint,integer) from public,anon,authenticated,noitra_web,noitra_registry_operator,noitra_registry_publisher;
revoke all on function private.read_registry_scan_manifests(uuid,uuid,bigint) from public,anon,authenticated,noitra_web,noitra_registry_operator,noitra_registry_publisher;
revoke all on function private.record_registry_capture_page(uuid,uuid,bigint,jsonb) from public,anon,authenticated,noitra_web,noitra_registry_operator,noitra_registry_publisher;
grant execute on function private.renew_registry_sync_job(uuid,uuid,bigint,integer) to noitra_registry_scanner,noitra_worker;
grant execute on function private.read_registry_scan_manifests(uuid,uuid,bigint) to noitra_registry_scanner,noitra_worker;
grant execute on function private.record_registry_capture_page(uuid,uuid,bigint,jsonb) to noitra_registry_scanner,noitra_worker;
grant execute on function private.enqueue_registry_sync_job(uuid,text,timestamptz,timestamptz) to noitra_worker;
grant execute on function private.claim_registry_sync_job(uuid,integer) to noitra_worker;
grant execute on function private.fail_registry_sync_job(uuid,uuid,bigint,text,integer) to noitra_worker;
commit;
