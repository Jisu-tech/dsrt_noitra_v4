begin;

alter table public.registry_publication_job_events drop constraint registry_publication_job_events_event_type_check;
alter table public.registry_publication_job_events add constraint registry_publication_job_events_event_type_check
 check(event_type in ('queued','reviewed','claimed','retry_scheduled','failed','lease_expired','succeeded'));

create table public.registry_publication_reviews (
 id uuid primary key default gen_random_uuid(),
 publication_job_id uuid not null unique references public.registry_publication_jobs(id) on delete restrict,
 sync_job_id uuid not null,
 scan_fence bigint not null check(scan_fence>0),
 catalog_key text not null check(catalog_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 expected_version bigint not null check(expected_version>=0),
 revision text not null check(length(revision) between 1 and 128),
 expires_at timestamptz not null,
 policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
 partition_ids uuid[] not null check(cardinality(partition_ids) between 1 and 128),
 evidence_digest text not null check(evidence_digest ~ '^[0-9a-f]{64}$'),
 decision_digest text not null check(decision_digest ~ '^[0-9a-f]{64}$'),
 reason_code text not null check(reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 reviewer_id uuid not null references auth.users(id) on delete restrict,
 reviewed_at timestamptz not null default clock_timestamp(),
 foreign key(sync_job_id,scan_fence) references public.registry_scan_completions(sync_job_id,scan_fence) on delete restrict,
 check(expires_at>reviewed_at),
 check(array_position(partition_ids,null) is null)
);
create trigger registry_publication_reviews_append_only before update or delete on public.registry_publication_reviews
 for each row execute function private.reject_append_only_change();
alter table public.registry_publication_reviews enable row level security;
revoke all on public.registry_publication_reviews from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher,noitra_registry_operator;
grant select,insert on public.registry_publication_reviews to noitra_rpc_owner;

create function private.review_registry_publication_candidate_v1(
 p_publication_job_id uuid,p_catalog_key text,p_expected_version bigint,p_revision text,p_expires_at timestamptz,
 p_policy_revision_id uuid,p_partition_ids uuid[],p_evidence_digest text,p_reviewer_id uuid,p_reason_code text
)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_job public.registry_publication_jobs%rowtype;
 v_completion public.registry_scan_completions%rowtype;
 v_head public.registry_catalog_heads%rowtype;
 v_review public.registry_publication_reviews%rowtype;
 v_count integer;
 v_providers integer;
 v_digest text;
 v_partitions uuid[];
begin
 if p_publication_job_id is null or p_catalog_key is null or p_catalog_key !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
  or p_expected_version is null or p_expected_version<0 or p_revision is null or length(p_revision) not between 1 and 128
  or p_expires_at is null or p_expires_at<=clock_timestamp() or p_policy_revision_id is null
  or p_partition_ids is null or cardinality(p_partition_ids) not between 1 and 128
  or array_position(p_partition_ids,null) is not null
  or (select count(distinct x) from unnest(p_partition_ids) x)<>cardinality(p_partition_ids)
  or p_evidence_digest is null or p_evidence_digest !~ '^[0-9a-f]{64}$'
  or p_reviewer_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
  raise exception 'INVALID_PUBLICATION_REVIEW' using errcode='P0001';
 end if;
 select * into v_job from public.registry_publication_jobs j where j.id=p_publication_job_id for update;
 if not found or v_job.state not in ('waiting_evidence','ready') then
  raise exception 'PUBLICATION_REVIEW_STATE_INVALID' using errcode='P0001';
 end if;
 select * into v_completion from public.registry_scan_completions c
  where c.sync_job_id=v_job.sync_job_id and c.scan_fence=v_job.scan_fence for share;
 if not found then raise exception 'REGISTRY_SCAN_COMPLETION_MISSING' using errcode='P0001'; end if;
 if not exists(select 1 from public.policy_revisions p where p.id=p_policy_revision_id and p.state='approved') then
  raise exception 'POLICY_REVISION_UNAVAILABLE' using errcode='P0001';
 end if;
 select h.* into v_head from public.registry_catalog_heads h where h.catalog_key=p_catalog_key for update;
 if found then
  if v_head.version<>p_expected_version then raise exception 'CATALOG_HEAD_CONFLICT' using errcode='P0001'; end if;
 elsif p_expected_version<>0 then raise exception 'CATALOG_HEAD_CONFLICT' using errcode='P0001'; end if;
 select count(*),count(distinct p.provider_id),array_agg(p.id order by p.id)
  into v_count,v_providers,v_partitions
  from unnest(p_partition_ids) x(id) join public.registry_provider_partitions p on p.id=x.id
  where p.completeness='complete' and p.completed_at<=clock_timestamp();
 if v_count<>cardinality(p_partition_ids) or v_providers<>v_count then
  raise exception 'PARTITION_SET_INVALID' using errcode='P0001';
 end if;
 if not exists(select 1 from unnest(p_partition_ids) x(id)
  join public.registry_provider_partitions p on p.id=x.id
  where p.provider_id=v_completion.provider_id and p.scope_digest=v_completion.source_scope_digest) then
  raise exception 'JOB_PARTITION_MISSING' using errcode='P0001';
 end if;
 if exists(select 1 from unnest(p_partition_ids) x(id)
  join public.registry_provider_partitions p on p.id=x.id
  where p.provider_id=v_completion.provider_id and p.scope_digest=v_completion.source_scope_digest
   and not exists(select 1 from public.registry_partition_observations po
    join public.registry_observations o on o.id=po.observation_id
    join public.registry_staging_pages sp on sp.observation_id=o.id
    where po.partition_id=p.id and o.provider_id=v_completion.provider_id
     and o.scope_digest=v_completion.source_scope_digest and o.source_type='inventory'
     and o.coverage_status='complete' and sp.sync_job_id=v_completion.sync_job_id
     and sp.fence=v_completion.scan_fence and sp.response_digest=o.captured_payload_digest)) then
  raise exception 'CURRENT_CAPTURE_INVENTORY_EVIDENCE_REQUIRED' using errcode='P0001';
 end if;
 if v_head.current_snapshot_id is not null and exists(
  select 1 from public.catalog_snapshot_partitions old where old.catalog_snapshot_id=v_head.current_snapshot_id
   and not exists(select 1 from unnest(p_partition_ids) x(id)
    join public.registry_provider_partitions incoming on incoming.id=x.id where incoming.provider_id=old.provider_id)) then
  raise exception 'PRIOR_PROVIDER_PARTITION_OMITTED' using errcode='P0001';
 end if;
 if v_head.current_snapshot_id is not null and exists(
  select 1 from unnest(p_partition_ids) x(id) join public.registry_provider_partitions incoming on incoming.id=x.id
   where incoming.provider_id<>v_completion.provider_id and not exists(
    select 1 from public.catalog_snapshot_partitions old where old.catalog_snapshot_id=v_head.current_snapshot_id
     and old.provider_id=incoming.provider_id and old.partition_id=incoming.id)) then
  raise exception 'UNSCOPED_PROVIDER_PARTITION_CHANGE' using errcode='P0001';
 end if;
 v_digest:=encode(extensions.digest(convert_to(jsonb_build_object('schemaVersion',1,
  'publicationJobId',p_publication_job_id,'syncJobId',v_completion.sync_job_id,'scanFence',v_completion.scan_fence::text,
  'scanSourceDigest',v_completion.source_digest,'catalogKey',p_catalog_key,'expectedVersion',p_expected_version,
  'revision',p_revision,'expiresAt',p_expires_at,'policyRevisionId',p_policy_revision_id,
  'partitionIds',to_jsonb(v_partitions),'evidenceDigest',p_evidence_digest,'reviewerId',p_reviewer_id,
  'reasonCode',p_reason_code)::text,'UTF8'),'sha256'),'hex');
 select * into v_review from public.registry_publication_reviews r where r.publication_job_id=p_publication_job_id;
 if found then
  if v_review.sync_job_id<>v_completion.sync_job_id or v_review.scan_fence<>v_completion.scan_fence
   or v_review.catalog_key<>p_catalog_key or v_review.expected_version<>p_expected_version
   or v_review.revision<>p_revision or v_review.expires_at<>p_expires_at
   or v_review.policy_revision_id<>p_policy_revision_id or v_review.partition_ids<>v_partitions
   or v_review.evidence_digest<>p_evidence_digest or v_review.reviewer_id<>p_reviewer_id
   or v_review.reason_code<>p_reason_code or v_review.decision_digest<>v_digest then
   raise exception 'PUBLICATION_REVIEW_CONFLICT' using errcode='P0001';
  end if;
  if v_job.state='waiting_evidence' then
   update public.registry_publication_jobs set state='ready',ready_at=clock_timestamp(),updated_at=clock_timestamp()
    where id=p_publication_job_id;
   insert into public.registry_publication_job_events(publication_job_id,fence,event_type,actor_id)
    values(p_publication_job_id,v_job.fence,'reviewed',p_reviewer_id);
  end if;
  return jsonb_build_object('schemaVersion',1,'publicationJobId',p_publication_job_id,'reviewId',v_review.id,
   'decisionDigest',v_review.decision_digest,'state','ready','replayed',true);
 end if;
 insert into public.registry_publication_reviews(publication_job_id,sync_job_id,scan_fence,catalog_key,
  expected_version,revision,expires_at,policy_revision_id,partition_ids,evidence_digest,decision_digest,reason_code,reviewer_id)
 values(p_publication_job_id,v_completion.sync_job_id,v_completion.scan_fence,p_catalog_key,p_expected_version,
  p_revision,p_expires_at,p_policy_revision_id,v_partitions,p_evidence_digest,v_digest,p_reason_code,p_reviewer_id)
 returning * into v_review;
 update public.registry_publication_jobs set state='ready',ready_at=clock_timestamp(),updated_at=clock_timestamp()
  where id=p_publication_job_id;
 insert into public.registry_publication_job_events(publication_job_id,fence,event_type,actor_id)
  values(p_publication_job_id,v_job.fence,'reviewed',p_reviewer_id);
 return jsonb_build_object('schemaVersion',1,'publicationJobId',p_publication_job_id,'reviewId',v_review.id,
  'decisionDigest',v_review.decision_digest,'state','ready','replayed',false);
end $$;

create function private.claim_registry_publication_job_v1(p_publisher_id uuid,p_lease_ms integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_job public.registry_publication_jobs%rowtype;
begin
 if p_publisher_id is null or p_lease_ms is null or p_lease_ms not between 10000 and 300000 then
  raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 select * into v_job from public.registry_publication_jobs j
  where (j.state='ready' and j.ready_at<=clock_timestamp())
   or (j.state='leased' and j.lease_until<=clock_timestamp())
  order by j.ready_at,j.created_at,j.id for update skip locked limit 1;
 if not found then return null; end if;
 if v_job.state='leased' then
  insert into public.registry_publication_job_events(publication_job_id,fence,event_type,reason_code,actor_id)
   values(v_job.id,v_job.fence,'lease_expired','LEASE_EXPIRED',p_publisher_id);
 end if;
 if v_job.attempts>=3 then
  update public.registry_publication_jobs set state='failed',lease_owner=null,lease_until=null,
   last_error_code='LEASE_EXPIRED',updated_at=clock_timestamp() where id=v_job.id;
  insert into public.registry_publication_job_events(publication_job_id,fence,event_type,reason_code,actor_id)
   values(v_job.id,v_job.fence,'failed','LEASE_EXPIRED',p_publisher_id);
  return null;
 end if;
 update public.registry_publication_jobs set state='leased',lease_owner=p_publisher_id,
  lease_until=clock_timestamp()+p_lease_ms*interval '1 millisecond',fence=fence+1,attempts=attempts+1,
  updated_at=clock_timestamp() where id=v_job.id returning * into v_job;
 insert into public.registry_publication_job_events(publication_job_id,fence,event_type,actor_id)
  values(v_job.id,v_job.fence,'claimed',p_publisher_id);
 return jsonb_build_object('schemaVersion',1,'publicationJobId',v_job.id,'syncJobId',v_job.sync_job_id,
  'scanFence',v_job.scan_fence::text,'publisherId',v_job.lease_owner,'leaseUntilUtc',v_job.lease_until,
  'fence',v_job.fence::text,'attempt',v_job.attempts);
end $$;

create function private.renew_registry_publication_job_v1(p_job_id uuid,p_publisher_id uuid,p_fence bigint,p_lease_ms integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_job public.registry_publication_jobs%rowtype;
begin
 if p_job_id is null or p_publisher_id is null or p_fence is null or p_fence<1
  or p_lease_ms is null or p_lease_ms not between 10000 and 300000 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 update public.registry_publication_jobs set lease_until=clock_timestamp()+p_lease_ms*interval '1 millisecond',
  updated_at=clock_timestamp() where id=p_job_id and state='leased' and lease_owner=p_publisher_id
   and fence=p_fence and lease_until>clock_timestamp() returning * into v_job;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 return jsonb_build_object('schemaVersion',1,'publicationJobId',v_job.id,'publisherId',v_job.lease_owner,
  'leaseUntilUtc',v_job.lease_until,'fence',v_job.fence::text);
end $$;

create function private.read_registry_publication_review_v1(p_job_id uuid,p_publisher_id uuid,p_fence bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_review public.registry_publication_reviews%rowtype; v_completion public.registry_scan_completions%rowtype;
begin
 if p_job_id is null or p_publisher_id is null or p_fence is null or p_fence<1 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 select r.* into v_review from public.registry_publication_jobs j
  join public.registry_publication_reviews r on r.publication_job_id=j.id
  where j.id=p_job_id and j.state='leased' and j.lease_owner=p_publisher_id and j.fence=p_fence
   and j.lease_until>clock_timestamp() for share of j;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select * into v_completion from public.registry_scan_completions c
  where c.sync_job_id=v_review.sync_job_id and c.scan_fence=v_review.scan_fence;
 if not found then raise exception 'REGISTRY_SCAN_COMPLETION_MISSING' using errcode='P0001'; end if;
 return jsonb_build_object('schemaVersion',1,'publicationJobId',p_job_id,'syncJobId',v_review.sync_job_id,
  'scanFence',v_review.scan_fence::text,'sourceDigest',v_completion.source_digest,'catalogKey',v_review.catalog_key,
  'expectedVersion',v_review.expected_version,'revision',v_review.revision,'expiresAt',v_review.expires_at,
  'policyRevisionId',v_review.policy_revision_id,'partitionIds',to_jsonb(v_review.partition_ids),
  'evidenceDigest',v_review.evidence_digest,'decisionDigest',v_review.decision_digest);
end $$;

create function private.fail_registry_publication_job_v1(p_job_id uuid,p_publisher_id uuid,p_fence bigint,p_error_code text,p_retry_delay_ms integer)
returns void language plpgsql security definer set search_path='' as $$
declare v_job public.registry_publication_jobs%rowtype; v_retry boolean;
begin
 if p_job_id is null or p_publisher_id is null or p_fence is null or p_fence<1
  or p_error_code is null or p_error_code !~ '^[A-Z][A-Z0-9_]{0,63}$'
  or p_retry_delay_ms is null or p_retry_delay_ms not between 0 and 3600000 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 select * into v_job from public.registry_publication_jobs j where j.id=p_job_id and j.state='leased'
  and j.lease_owner=p_publisher_id and j.fence=p_fence and j.lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 v_retry:=v_job.attempts<3 and p_retry_delay_ms>0;
 update public.registry_publication_jobs set state=case when v_retry then 'ready' else 'failed' end,
  ready_at=clock_timestamp()+p_retry_delay_ms*interval '1 millisecond',lease_owner=null,lease_until=null,
  last_error_code=p_error_code,updated_at=clock_timestamp() where id=p_job_id;
 insert into public.registry_publication_job_events(publication_job_id,fence,event_type,reason_code,actor_id)
  values(p_job_id,p_fence,case when v_retry then 'retry_scheduled' else 'failed' end,p_error_code,p_publisher_id);
end $$;

create function private.enforce_registry_publication_review_v1()
returns trigger language plpgsql security definer set search_path='' as $$
declare v_job public.registry_publication_jobs%rowtype; v_review public.registry_publication_reviews%rowtype;
 v_completion public.registry_scan_completions%rowtype; v_snapshot public.catalog_snapshots%rowtype;
 v_partition_ids uuid[]; v_expected_digest text;
begin
 select j.* into v_job from public.registry_publication_jobs j where j.sync_job_id=new.sync_job_id
  and j.scan_fence=new.sync_job_fence for share;
 if not found or v_job.state<>'leased' or v_job.lease_owner is distinct from new.publisher_id
  or v_job.lease_until<=clock_timestamp() then raise exception 'PUBLICATION_LEASE_INVALID' using errcode='P0001'; end if;
 select r.* into v_review from public.registry_publication_reviews r where r.publication_job_id=v_job.id;
 if not found then raise exception 'PUBLICATION_REVIEW_REQUIRED' using errcode='P0001'; end if;
 select * into v_completion from public.registry_scan_completions c
  where c.sync_job_id=v_review.sync_job_id and c.scan_fence=v_review.scan_fence;
 select * into v_snapshot from public.catalog_snapshots s where s.id=new.snapshot_id;
 select array_agg(p.partition_id order by p.partition_id) into v_partition_ids
  from public.catalog_snapshot_partitions p where p.catalog_snapshot_id=new.snapshot_id;
 v_expected_digest:=encode(extensions.digest(convert_to(jsonb_build_object('schemaVersion',1,
  'scanSourceDigest',v_completion.source_digest,
  'partitions',coalesce((select jsonb_agg(jsonb_build_array(p.provider_id,p.id,p.partition_digest) order by p.provider_id)
   from unnest(v_review.partition_ids) x(id) join public.registry_provider_partitions p on p.id=x.id),'[]'::jsonb)
  )::text,'UTF8'),'sha256'),'hex');
 if v_review.catalog_key<>new.catalog_key or v_review.expected_version<>new.prior_version
  or v_review.revision<>v_snapshot.revision or v_review.expires_at<>v_snapshot.expires_at
  or v_review.policy_revision_id<>v_snapshot.policy_revision_id or v_review.partition_ids<>v_partition_ids
  or new.source_digest<>v_expected_digest then
  raise exception 'PUBLICATION_REVIEW_BINDING_MISMATCH' using errcode='P0001';
 end if;
 return new;
end $$;

create trigger registry_publications_review_gate before insert on public.registry_publications
 for each row execute function private.enforce_registry_publication_review_v1();

alter function private.review_registry_publication_candidate_v1(uuid,text,bigint,text,timestamptz,uuid,uuid[],text,uuid,text) owner to noitra_rpc_owner;
alter function private.claim_registry_publication_job_v1(uuid,integer) owner to noitra_rpc_owner;
alter function private.renew_registry_publication_job_v1(uuid,uuid,bigint,integer) owner to noitra_rpc_owner;
alter function private.read_registry_publication_review_v1(uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.fail_registry_publication_job_v1(uuid,uuid,bigint,text,integer) owner to noitra_rpc_owner;
alter function private.enforce_registry_publication_review_v1() owner to noitra_rpc_owner;

set local role noitra_rpc_owner;
revoke all on function private.review_registry_publication_candidate_v1(uuid,text,bigint,text,timestamptz,uuid,uuid[],text,uuid,text)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher;
revoke all on function private.claim_registry_publication_job_v1(uuid,integer)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_operator;
revoke all on function private.renew_registry_publication_job_v1(uuid,uuid,bigint,integer)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_operator;
revoke all on function private.read_registry_publication_review_v1(uuid,uuid,bigint)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_operator;
revoke all on function private.fail_registry_publication_job_v1(uuid,uuid,bigint,text,integer)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_operator;
revoke all on function private.enforce_registry_publication_review_v1() from public,anon,authenticated,noitra_web,noitra_worker;
grant execute on function private.review_registry_publication_candidate_v1(uuid,text,bigint,text,timestamptz,uuid,uuid[],text,uuid,text)
 to noitra_registry_operator,postgres;
grant execute on function private.claim_registry_publication_job_v1(uuid,integer) to noitra_registry_publisher;
grant execute on function private.renew_registry_publication_job_v1(uuid,uuid,bigint,integer) to noitra_registry_publisher;
grant execute on function private.read_registry_publication_review_v1(uuid,uuid,bigint) to noitra_registry_publisher;
grant execute on function private.fail_registry_publication_job_v1(uuid,uuid,bigint,text,integer) to noitra_registry_publisher;
commit;
