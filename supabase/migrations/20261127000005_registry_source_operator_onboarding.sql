-- Explicit, audited operator onboarding for public registry source manifests.
-- The RPC admits only reviewed manifests and queues one bounded scanner job.
begin;

create table public.registry_source_manifest_reviews (
 review_id uuid primary key default gen_random_uuid(),
 source_manifest_id uuid not null references public.registry_source_manifests(id) on delete restrict,
 decision text not null check(decision in ('approved_for_capture')),
 reason_code text not null check(reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 evidence_digest text not null check(evidence_digest ~ '^[0-9a-f]{64}$'),
 actor_id uuid not null references auth.users(id) on delete restrict,
 created_at timestamptz not null default clock_timestamp(),
 unique(source_manifest_id,decision,evidence_digest)
);
create trigger registry_source_manifest_reviews_append_only before update or delete
 on public.registry_source_manifest_reviews for each row execute function private.reject_append_only_change();
alter table public.registry_source_manifest_reviews enable row level security;
revoke all on public.registry_source_manifest_reviews from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher,noitra_registry_operator;
grant select,insert on public.registry_source_manifest_reviews to noitra_rpc_owner;

create function private.register_registry_source_manifest_v1(
 p_manifest jsonb,p_actor_id uuid,p_reason_code text,p_evidence_digest text,p_slot_at timestamptz
)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_manifest public.registry_source_manifests%rowtype;
 v_provider uuid;
 v_manifest_id uuid;
 v_job_id uuid;
 v_existing_review public.registry_source_manifest_reviews%rowtype;
 v_keys integer;
begin
 if p_manifest is null or jsonb_typeof(p_manifest)<>'object' or p_actor_id is null
  or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$'
  or p_evidence_digest is null or p_evidence_digest !~ '^[0-9a-f]{64}$'
  or p_slot_at is null or date_part('minute',p_slot_at at time zone 'UTC')<>0
  or date_part('hour',p_slot_at at time zone 'UTC') not in (0,6,12,18)
  or p_manifest->>'schemaVersion'<>'1' or p_manifest->>'approvalState'<>'approved'
  or p_manifest->'credentialRole' is distinct from 'null'::jsonb then
  raise exception 'INVALID_REGISTRY_SOURCE_REVIEW' using errcode='P0001';
 end if;
 select count(*) into v_keys from jsonb_object_keys(p_manifest);
 if v_keys<>16 or exists(select 1 from jsonb_object_keys(p_manifest) as k(key) where key not in (
  'schemaVersion','id','providerId','sourceKey','revision','approvalState','host','paths','credentialRole',
  'responseSchemaRevision','coverageScopeDigest','pagination','requestTimeoutMs','maxPages','maxDecodedBytes','manifestDigest')) then
  raise exception 'INVALID_REGISTRY_SOURCE_REVIEW' using errcode='P0001';
 end if;
 v_manifest_id:=(p_manifest->>'id')::uuid;
 v_provider:=(p_manifest->>'providerId')::uuid;
 if not exists(select 1 from public.registry_providers p where p.id=v_provider)
  or exists(select 1 from public.registry_source_manifests m where m.provider_id=v_provider
    and m.coverage_scope_digest=p_manifest->>'coverageScopeDigest' and m.approval_state='approved'
    and m.id<>v_manifest_id and m.source_key=p_manifest->>'sourceKey') then
  raise exception 'REGISTRY_SOURCE_REVIEW_SCOPE_UNAVAILABLE' using errcode='P0001';
 end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('registry-source-manifest:'||v_manifest_id::text,0));
 select * into v_manifest from public.registry_source_manifests m where m.id=v_manifest_id for update;
 if found then
  if v_manifest.provider_id<>v_provider or v_manifest.source_key<>p_manifest->>'sourceKey'
   or v_manifest.revision<>p_manifest->>'revision' or v_manifest.approval_state<>'approved'
   or v_manifest.host<>p_manifest->>'host' or to_jsonb(v_manifest.paths)<>p_manifest->'paths'
   or v_manifest.credential_role is not null or v_manifest.response_schema_revision<>p_manifest->>'responseSchemaRevision'
   or v_manifest.coverage_scope_digest<>p_manifest->>'coverageScopeDigest' or v_manifest.pagination<>p_manifest->'pagination'
   or v_manifest.request_timeout_ms<>(p_manifest->>'requestTimeoutMs')::integer
   or v_manifest.max_pages<>(p_manifest->>'maxPages')::integer
   or v_manifest.max_decoded_bytes<>(p_manifest->>'maxDecodedBytes')::integer
   or v_manifest.manifest_digest<>p_manifest->>'manifestDigest' then
   raise exception 'REGISTRY_SOURCE_MANIFEST_CONFLICT' using errcode='P0001';
  end if;
 else
  insert into public.registry_source_manifests(id,provider_id,source_key,revision,approval_state,host,paths,credential_role,
   response_schema_revision,coverage_scope_digest,pagination,request_timeout_ms,max_pages,max_decoded_bytes,manifest_digest)
  values(v_manifest_id,v_provider,p_manifest->>'sourceKey',p_manifest->>'revision','approved',p_manifest->>'host',
   array(select jsonb_array_elements_text(p_manifest->'paths')),null,p_manifest->>'responseSchemaRevision',
   p_manifest->>'coverageScopeDigest',p_manifest->'pagination',(p_manifest->>'requestTimeoutMs')::integer,
   (p_manifest->>'maxPages')::integer,(p_manifest->>'maxDecodedBytes')::integer,p_manifest->>'manifestDigest')
  returning * into v_manifest;
 end if;
 select * into v_existing_review from public.registry_source_manifest_reviews r
  where r.source_manifest_id=v_manifest_id and r.decision='approved_for_capture' and r.evidence_digest=p_evidence_digest;
 if found then
  if v_existing_review.actor_id<>p_actor_id or v_existing_review.reason_code<>p_reason_code then
   raise exception 'REGISTRY_SOURCE_REVIEW_CONFLICT' using errcode='P0001';
  end if;
 else
  insert into public.registry_source_manifest_reviews(source_manifest_id,decision,reason_code,evidence_digest,actor_id)
   values(v_manifest_id,'approved_for_capture',p_reason_code,p_evidence_digest,p_actor_id);
 end if;
 select private.enqueue_registry_sync_job(v_provider,p_manifest->>'coverageScopeDigest',p_slot_at,clock_timestamp()) into v_job_id;
 return jsonb_build_object('schemaVersion',1,'manifestId',v_manifest_id,'syncJobId',v_job_id,
  'approvalState','approved','replayed',v_existing_review.review_id is not null);
end $$;

alter function private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher;
grant execute on function private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)
 to noitra_registry_operator,postgres;
commit;
