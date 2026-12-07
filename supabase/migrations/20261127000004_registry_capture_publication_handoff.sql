begin;

-- Separate successful source capture from provider-fact parsing and publication.
-- A scanner must not retain an execution lease while an operator/publisher reviews evidence.

alter table public.registry_sync_events drop constraint if exists registry_sync_events_event_type_check;
alter table public.registry_sync_events add constraint registry_sync_events_event_type_check
 check(event_type in ('queued','claimed','retry_scheduled','failed','lease_expired','captured','published'));

create table public.registry_scan_completions (
 sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
 scan_fence bigint not null check(scan_fence>0),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 source_scope_digest text not null check(source_scope_digest ~ '^[0-9a-f]{64}$'),
 manifest_ids uuid[] not null check(cardinality(manifest_ids) between 1 and 64),
 source_digest text not null check(source_digest ~ '^[0-9a-f]{64}$'),
 scanner_id uuid not null,
 completed_at timestamptz not null default clock_timestamp(),
 primary key(sync_job_id,scan_fence),
 unique(sync_job_id,scan_fence,provider_id,source_scope_digest)
);

create table public.registry_publication_jobs (
 id uuid primary key default gen_random_uuid(),
 sync_job_id uuid not null,
 scan_fence bigint not null,
 state text not null default 'waiting_evidence' check(state in ('waiting_evidence','ready','leased','succeeded','failed','cancelled')),
 ready_at timestamptz not null default clock_timestamp(),
 lease_owner uuid,
 lease_until timestamptz,
 fence bigint not null default 0 check(fence>=0),
 attempts integer not null default 0 check(attempts between 0 and 100),
 last_error_code text check(last_error_code is null or last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 foreign key(sync_job_id,scan_fence) references public.registry_scan_completions(sync_job_id,scan_fence) on delete restrict,
 unique(sync_job_id,scan_fence),
 check((state='leased' and lease_owner is not null and lease_until is not null) or (state<>'leased' and lease_owner is null and lease_until is null))
);
create index registry_publication_jobs_ready on public.registry_publication_jobs(ready_at,created_at) where state='ready';
create index registry_publication_jobs_expired on public.registry_publication_jobs(lease_until,created_at) where state='leased';

create table public.registry_publication_job_events (
 id uuid primary key default gen_random_uuid(),
 publication_job_id uuid not null references public.registry_publication_jobs(id) on delete restrict,
 fence bigint not null check(fence>=0),
 event_type text not null check(event_type in ('queued','claimed','retry_scheduled','failed','lease_expired','succeeded')),
 reason_code text check(reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 actor_id uuid,
 created_at timestamptz not null default clock_timestamp(),
 check((event_type in ('retry_scheduled','failed','lease_expired') and reason_code is not null) or event_type not in ('retry_scheduled','failed','lease_expired'))
);

create function private.finish_registry_sync_capture_v1(p_job_id uuid,p_lease_owner uuid,p_fence bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_job public.registry_sync_jobs%rowtype;
 v_manifest_ids uuid[];
 v_manifest_count integer;
 v_source_digest text;
 v_existing public.registry_scan_completions%rowtype;
 v_manifest_id uuid;
 v_page_count integer;
 v_first_page integer;
 v_last_page integer;
 v_complete_page_count integer;
 v_complete_observation_id uuid;
begin
 if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence<1 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 select * into v_job from public.registry_sync_jobs j where j.id=p_job_id and j.state='leased'
  and j.lease_owner=p_lease_owner and j.fence=p_fence and j.lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select coalesce(array_agg(m.id order by m.id),'{}'::uuid[]),count(*)::integer into v_manifest_ids,v_manifest_count
  from public.registry_source_manifests m where m.provider_id=v_job.provider_id
   and m.coverage_scope_digest=v_job.source_scope_digest and m.approval_state='approved';
 if v_manifest_count=0 then raise exception 'REGISTRY_SOURCE_NOT_APPROVED' using errcode='P0001'; end if;
 foreach v_manifest_id in array v_manifest_ids loop
  select count(*)::integer,min(sp.page_index),max(sp.page_index)
   into v_page_count,v_first_page,v_last_page
   from public.registry_staging_pages sp where sp.sync_job_id=p_job_id and sp.fence=p_fence and sp.source_manifest_id=v_manifest_id;
  if v_page_count=0 or v_first_page<>0 or v_last_page<>v_page_count-1 or v_page_count>50
   or exists(select 1 from (
      select sp.page_index,sp.request_cursor_digest,sp.next_cursor_digest,
       row_number() over(partition by o.verified_uri order by sp.page_index) as path_page_number,
       count(*) over(partition by o.verified_uri) as path_page_count,
       lag(sp.next_cursor_digest) over(partition by o.verified_uri order by sp.page_index) as prior_next_cursor_digest
      from public.registry_staging_pages sp join public.registry_observations o on o.id=sp.observation_id
      where sp.sync_job_id=p_job_id and sp.fence=p_fence and sp.source_manifest_id=v_manifest_id
     ) chain where (chain.path_page_number=1 and chain.request_cursor_digest is not null)
       or (chain.path_page_number>1 and chain.request_cursor_digest is distinct from chain.prior_next_cursor_digest)
       or ((chain.path_page_number=chain.path_page_count) is distinct from (chain.next_cursor_digest is null)))
   or exists(select 1 from public.registry_staging_pages sp join public.registry_observations o on o.id=sp.observation_id
      where sp.sync_job_id=p_job_id and sp.fence=p_fence and sp.source_manifest_id=v_manifest_id
       and (o.provider_id<>v_job.provider_id or o.source_manifest_id<>v_manifest_id or o.scope_digest<>v_job.source_scope_digest
        or o.captured_payload_digest<>sp.response_digest or o.private_capture_ref not like 'noitra-registry-evidence/%')) then
   raise exception 'REGISTRY_CAPTURE_INCOMPLETE' using errcode='P0001';
  end if;
 end loop;
 select count(*)::integer into v_complete_page_count from public.registry_staging_pages sp
  join public.registry_observations o on o.id=sp.observation_id
  where sp.sync_job_id=p_job_id and sp.fence=p_fence and o.coverage_status='complete';
 if v_complete_page_count<>1 then raise exception 'REGISTRY_CAPTURE_COMPLETION_MARKER_INVALID' using errcode='P0001'; end if;
 select sp.observation_id into v_complete_observation_id from public.registry_staging_pages sp
  join public.registry_observations o on o.id=sp.observation_id
  where sp.sync_job_id=p_job_id and sp.fence=p_fence and o.coverage_status='complete';
 select encode(extensions.digest(convert_to(coalesce(jsonb_agg(jsonb_build_array(sp.source_manifest_id,sp.page_index,
   sp.request_cursor_digest,sp.response_digest,sp.next_cursor_digest,o.private_capture_ref) order by sp.source_manifest_id,sp.page_index),'[]'::jsonb)::text,'UTF8'),'sha256'),'hex')
  into v_source_digest
  from public.registry_staging_pages sp join public.registry_observations o on o.id=sp.observation_id
  where sp.sync_job_id=p_job_id and sp.fence=p_fence;
 select * into v_existing from public.registry_scan_completions c where c.sync_job_id=p_job_id and c.scan_fence=p_fence;
 if found then
  if v_existing.provider_id<>v_job.provider_id or v_existing.source_scope_digest<>v_job.source_scope_digest
   or v_existing.source_digest<>v_source_digest or v_existing.manifest_ids<>v_manifest_ids then
   raise exception 'REGISTRY_SCAN_COMPLETION_CONFLICT' using errcode='P0001';
  end if;
 else
  insert into public.registry_scan_completions(sync_job_id,scan_fence,provider_id,source_scope_digest,manifest_ids,source_digest,scanner_id)
   values(p_job_id,p_fence,v_job.provider_id,v_job.source_scope_digest,v_manifest_ids,v_source_digest,p_lease_owner);
  insert into public.registry_publication_jobs(sync_job_id,scan_fence,state)
   values(p_job_id,p_fence,'waiting_evidence');
  insert into public.registry_publication_job_events(publication_job_id,fence,event_type,actor_id)
   select id,0,'queued',p_lease_owner from public.registry_publication_jobs where sync_job_id=p_job_id and scan_fence=p_fence;
 end if;
 update public.registry_source_heads set last_attempt_observation_id=v_complete_observation_id,
  last_complete_observation_id=v_complete_observation_id,last_complete_at=clock_timestamp(),status='fresh',
  head_version=head_version+1,updated_at=clock_timestamp()
  where provider_id=v_job.provider_id and source_scope_digest=v_job.source_scope_digest;
 update public.registry_sync_jobs set state='succeeded',lease_owner=null,lease_until=null,last_error_code=null,updated_at=clock_timestamp()
  where id=p_job_id and state='leased' and lease_owner=p_lease_owner and fence=p_fence;
 insert into public.registry_sync_events(sync_job_id,fence,event_type,actor_id) values(p_job_id,p_fence,'captured',p_lease_owner);
 return jsonb_build_object('schemaVersion',1,'syncJobId',p_job_id,'scanFence',p_fence::text,
  'sourceDigest',v_source_digest,'manifestCount',v_manifest_count,'state','waiting_evidence');
end $$;

-- Wrap the first-generation recorder so no page, including the final marker,
-- makes the source head fresh before finish_registry_sync_capture_v1 validates
-- every approved manifest and its complete cursor chains.
create function private.record_registry_capture_page_v2(p_job_id uuid,p_lease_owner uuid,p_fence bigint,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_job public.registry_sync_jobs%rowtype;
 v_previous_complete_id uuid;
 v_previous_complete_at timestamptz;
 v_receipt jsonb;
 v_observation_id uuid;
begin
 select * into v_job from public.registry_sync_jobs j where j.id=p_job_id and j.state='leased'
  and j.lease_owner=p_lease_owner and j.fence=p_fence and j.lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select last_complete_observation_id,last_complete_at into v_previous_complete_id,v_previous_complete_at
  from public.registry_source_heads where provider_id=v_job.provider_id and source_scope_digest=v_job.source_scope_digest for update;
 select private.record_registry_capture_page(p_job_id,p_lease_owner,p_fence,p_page) into v_receipt;
 v_observation_id:=(v_receipt->>'observationId')::uuid;
 update public.registry_source_heads set last_attempt_observation_id=v_observation_id,
  last_complete_observation_id=v_previous_complete_id,last_complete_at=v_previous_complete_at,
  status='partial',updated_at=clock_timestamp()
  where provider_id=v_job.provider_id and source_scope_digest=v_job.source_scope_digest;
 return v_receipt;
end $$;

create trigger registry_scan_completions_append_only before update or delete on public.registry_scan_completions for each row execute function private.reject_append_only_change();
create trigger registry_publication_job_events_append_only before update or delete on public.registry_publication_job_events for each row execute function private.reject_append_only_change();
alter table public.registry_scan_completions enable row level security;
alter table public.registry_publication_jobs enable row level security;
alter table public.registry_publication_job_events enable row level security;
revoke all on public.registry_scan_completions,public.registry_publication_jobs,public.registry_publication_job_events from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher;
grant select,insert on public.registry_scan_completions to noitra_rpc_owner;
grant select,insert,update on public.registry_publication_jobs to noitra_rpc_owner;
grant select,insert on public.registry_publication_job_events to noitra_rpc_owner;

alter function private.finish_registry_sync_capture_v1(uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.finish_registry_sync_capture_v1(uuid,uuid,bigint) from public,anon,authenticated,noitra_web,noitra_registry_operator,noitra_registry_publisher;
revoke all on function private.record_registry_capture_page(uuid,uuid,bigint,jsonb) from noitra_worker,noitra_registry_scanner;
revoke all on function private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb) from public,anon,authenticated,noitra_web,noitra_registry_operator,noitra_registry_publisher;
grant execute on function private.finish_registry_sync_capture_v1(uuid,uuid,bigint) to noitra_worker,noitra_registry_scanner;
grant execute on function private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb) to noitra_worker,noitra_registry_scanner;

commit;
