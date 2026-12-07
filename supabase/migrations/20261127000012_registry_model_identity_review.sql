begin;

-- A verified provider ID is an identity fact. Family grouping is a separate
-- classification and remains null until an operator has evidence to assign it.
alter table public.provider_model_identities alter column family_id drop not null;

create table public.registry_model_identity_evidence (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null,
 model_identity_id uuid not null,
 candidate_id uuid not null references public.registry_model_inventory_candidates(id) on delete restrict,
 sync_job_id uuid not null,
 scan_fence bigint not null check(scan_fence>0),
 observation_id uuid not null,
 candidate_digest text not null check(candidate_digest ~ '^[0-9a-f]{64}$'),
 recorded_at timestamptz not null default clock_timestamp(),
 foreign key(provider_id,model_identity_id) references public.provider_model_identities(provider_id,id) on delete restrict,
 foreign key(sync_job_id,scan_fence) references public.registry_scan_completions(sync_job_id,scan_fence) on delete restrict,
 foreign key(provider_id,observation_id) references public.registry_observations(provider_id,id) on delete restrict,
 unique(candidate_id,observation_id)
);

create table public.registry_model_identity_reviews (
 sync_job_id uuid not null,
 scan_fence bigint not null check(scan_fence>0),
 provider_id uuid not null,
 source_manifest_id uuid not null,
 source_scope_digest text not null check(source_scope_digest ~ '^[0-9a-f]{64}$'),
 candidate_set_digest text not null check(candidate_set_digest ~ '^[0-9a-f]{64}$'),
 candidate_count integer not null check(candidate_count>0),
 identity_count integer not null check(identity_count>0 and identity_count<=candidate_count),
 review_evidence_digest text not null check(review_evidence_digest ~ '^[0-9a-f]{64}$'),
 decision_digest text not null check(decision_digest ~ '^[0-9a-f]{64}$'),
 reason_code text not null check(reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 reviewer_id uuid not null references auth.users(id) on delete restrict,
 reviewed_at timestamptz not null default clock_timestamp(),
 primary key(sync_job_id,scan_fence,source_manifest_id),
 foreign key(sync_job_id,scan_fence,provider_id,source_scope_digest)
  references public.registry_scan_completions(sync_job_id,scan_fence,provider_id,source_scope_digest) on delete restrict,
 foreign key(provider_id,source_manifest_id)
  references public.registry_source_manifests(provider_id,id) on delete restrict
);

create trigger registry_model_identity_evidence_append_only before update or delete
 on public.registry_model_identity_evidence for each row execute function private.reject_append_only_change();
create trigger registry_model_identity_reviews_append_only before update or delete
 on public.registry_model_identity_reviews for each row execute function private.reject_append_only_change();

alter table public.registry_model_identity_evidence enable row level security;
alter table public.registry_model_identity_reviews enable row level security;
revoke all on public.registry_model_identity_evidence,public.registry_model_identity_reviews
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher,noitra_registry_operator;
grant select,insert on public.registry_model_identity_evidence,public.registry_model_identity_reviews to noitra_rpc_owner;

create function private.review_registry_model_identity_candidates_v1(
 p_job_id uuid,p_fence bigint,p_manifest_id uuid,p_candidate_count integer,p_candidate_set_digest text,
 p_review_evidence_digest text,p_reviewer_id uuid,p_reason_code text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_completion public.registry_scan_completions%rowtype;
 v_manifest public.registry_source_manifests%rowtype;
 v_actual_count integer;
 v_identity_count integer;
 v_actual_digest text;
 v_decision_digest text;
 v_existing public.registry_model_identity_reviews%rowtype;
begin
 if p_job_id is null or p_fence is null or p_fence<1 or p_manifest_id is null
  or p_candidate_count is null or p_candidate_count<1
  or coalesce(p_candidate_set_digest,'') !~ '^[0-9a-f]{64}$'
  or coalesce(p_review_evidence_digest,'') !~ '^[0-9a-f]{64}$'
  or p_reviewer_id is null or coalesce(p_reason_code,'') !~ '^[A-Z][A-Z0-9_]{0,63}$' then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select * into v_completion from public.registry_scan_completions c
  where c.sync_job_id=p_job_id and c.scan_fence=p_fence;
 if not found then raise exception 'REGISTRY_SCAN_COMPLETION_MISSING' using errcode='P0001'; end if;
 select * into v_manifest from public.registry_source_manifests m
  where m.id=p_manifest_id and m.provider_id=v_completion.provider_id
   and m.coverage_scope_digest=v_completion.source_scope_digest and m.approval_state='approved'
   and m.credential_role is null and p_manifest_id=any(v_completion.manifest_ids);
 if not found then raise exception 'REGISTRY_REVIEW_MANIFEST_INVALID' using errcode='P0001'; end if;

 select count(*)::integer,count(distinct c.model_id)::integer,
  encode(extensions.digest(convert_to(coalesce(string_agg(c.candidate_digest,E'\n' order by c.model_id),''),'UTF8'),'sha256'),'hex')
  into v_actual_count,v_identity_count,v_actual_digest
  from public.registry_model_inventory_candidates c
  where c.sync_job_id=p_job_id and c.scan_fence=p_fence
   and c.provider_id=v_completion.provider_id and c.source_manifest_id=p_manifest_id;
 if v_actual_count<>p_candidate_count or v_actual_digest<>p_candidate_set_digest or v_identity_count<1 then
  raise exception 'REGISTRY_REVIEW_CANDIDATE_SET_MISMATCH' using errcode='P0001';
 end if;
 if exists(
  select 1 from public.registry_model_inventory_candidates c
  where c.sync_job_id=p_job_id and c.scan_fence=p_fence
   and c.provider_id=v_completion.provider_id and c.source_manifest_id=p_manifest_id
   and (c.source_scope_digest<>v_completion.source_scope_digest or c.parser_revision<>v_manifest.response_schema_revision
    or jsonb_typeof(c.candidate->'evidence')<>'array' or jsonb_array_length(c.candidate->'evidence')<1
    or exists(select 1 from jsonb_array_elements(c.candidate->'evidence') as evidence_items(evidence)
      where not exists(select 1 from public.registry_observations o
       join public.registry_staging_pages sp on sp.observation_id=o.id
       where o.id=(evidence->>'observationId')::uuid and o.provider_id=c.provider_id
        and o.source_manifest_id=c.source_manifest_id and o.scope_digest=c.source_scope_digest
        and o.source_type='inventory' and o.coverage_status='complete'
        and o.captured_payload_digest=evidence->>'responseDigest'
        and o.verified_uri=evidence->>'verifiedUri'
        and o.fetched_at=(evidence->>'fetchedAtUtc')::timestamptz
        and sp.sync_job_id=c.sync_job_id and sp.fence=c.scan_fence
        and sp.source_manifest_id=c.source_manifest_id and sp.response_digest=o.captured_payload_digest)))) then
  raise exception 'REGISTRY_REVIEW_CANDIDATE_EVIDENCE_INVALID' using errcode='P0001';
 end if;

 v_decision_digest:=encode(extensions.digest(convert_to(jsonb_build_object(
  'schemaVersion',1,'syncJobId',p_job_id,'scanFence',p_fence::text,'providerId',v_completion.provider_id,
  'sourceManifestId',p_manifest_id,'sourceScopeDigest',v_completion.source_scope_digest,
  'candidateSetDigest',v_actual_digest,'candidateCount',v_actual_count,'identityCount',v_identity_count,
  'reviewEvidenceDigest',p_review_evidence_digest,'reviewerId',p_reviewer_id,'reasonCode',p_reason_code
 )::text,'UTF8'),'sha256'),'hex');
 select * into v_existing from public.registry_model_identity_reviews r
  where r.sync_job_id=p_job_id and r.scan_fence=p_fence and r.source_manifest_id=p_manifest_id;
 if found then
  if v_existing.provider_id<>v_completion.provider_id or v_existing.source_scope_digest<>v_completion.source_scope_digest
   or v_existing.candidate_set_digest<>v_actual_digest or v_existing.candidate_count<>v_actual_count
   or v_existing.identity_count<>v_identity_count or v_existing.review_evidence_digest<>p_review_evidence_digest
   or v_existing.decision_digest<>v_decision_digest or v_existing.reason_code<>p_reason_code
   or v_existing.reviewer_id<>p_reviewer_id then
   raise exception 'REGISTRY_IDENTITY_REVIEW_CONFLICT' using errcode='P0001';
  end if;
  return jsonb_build_object('schemaVersion',1,'syncJobId',p_job_id,'scanFence',p_fence::text,
   'sourceManifestId',p_manifest_id,'candidateCount',v_actual_count,'identityCount',v_identity_count,
   'candidateSetDigest',v_actual_digest,'decisionDigest',v_decision_digest,'replayed',true);
 end if;

 insert into public.provider_model_identities(provider_id,family_id,provider_model_id)
  select distinct c.provider_id,null::uuid,c.model_id from public.registry_model_inventory_candidates c
  where c.sync_job_id=p_job_id and c.scan_fence=p_fence and c.provider_id=v_completion.provider_id
   and c.source_manifest_id=p_manifest_id
  on conflict(provider_id,provider_model_id) do nothing;
 insert into public.registry_model_identity_evidence(provider_id,model_identity_id,candidate_id,sync_job_id,
  scan_fence,observation_id,candidate_digest)
  select c.provider_id,i.id,c.id,c.sync_job_id,c.scan_fence,(evidence->>'observationId')::uuid,c.candidate_digest
  from public.registry_model_inventory_candidates c
  cross join lateral jsonb_array_elements(c.candidate->'evidence') as evidence_items(evidence)
  join public.provider_model_identities i on i.provider_id=c.provider_id and i.provider_model_id=c.model_id
  where c.sync_job_id=p_job_id and c.scan_fence=p_fence and c.provider_id=v_completion.provider_id
   and c.source_manifest_id=p_manifest_id
  on conflict(candidate_id,observation_id) do nothing;
 if exists(select 1 from public.registry_model_inventory_candidates c
  cross join lateral jsonb_array_elements(c.candidate->'evidence') as evidence_items(evidence)
  where c.sync_job_id=p_job_id and c.scan_fence=p_fence and c.provider_id=v_completion.provider_id
   and c.source_manifest_id=p_manifest_id and not exists(
    select 1 from public.registry_model_identity_evidence e where e.candidate_id=c.id
     and e.observation_id=(evidence->>'observationId')::uuid and e.provider_id=c.provider_id
     and e.candidate_digest=c.candidate_digest)) then
  raise exception 'REGISTRY_IDENTITY_EVIDENCE_CONFLICT' using errcode='P0001';
 end if;
 insert into public.registry_model_identity_reviews(sync_job_id,scan_fence,provider_id,source_manifest_id,
  source_scope_digest,candidate_set_digest,candidate_count,identity_count,review_evidence_digest,
  decision_digest,reason_code,reviewer_id)
 values(p_job_id,p_fence,v_completion.provider_id,p_manifest_id,v_completion.source_scope_digest,
  v_actual_digest,v_actual_count,v_identity_count,p_review_evidence_digest,v_decision_digest,p_reason_code,p_reviewer_id);
 return jsonb_build_object('schemaVersion',1,'syncJobId',p_job_id,'scanFence',p_fence::text,
  'sourceManifestId',p_manifest_id,'candidateCount',v_actual_count,'identityCount',v_identity_count,
  'candidateSetDigest',v_actual_digest,'decisionDigest',v_decision_digest,'replayed',false);
end $$;

alter function private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)
 owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher;
grant execute on function private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)
 to noitra_registry_operator,postgres;
commit;
