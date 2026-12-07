alter table public.catalog_snapshots
 add column policy_revision_id uuid references public.policy_revisions(id) on delete restrict,
 add column publication_sequence bigint,
 add constraint catalog_publication_metadata_check check(
  (policy_revision_id is null and publication_sequence is null) or
  (policy_revision_id is not null and publication_sequence is not null and publication_sequence>0)
 );

create table public.registry_catalog_heads (
 catalog_key text primary key check(catalog_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 current_snapshot_id uuid references public.catalog_snapshots(id) on delete restrict,
 version bigint not null default 0 check(version>=0),
 updated_at timestamptz not null default clock_timestamp(),
 check((version=0 and current_snapshot_id is null) or (version>0 and current_snapshot_id is not null))
);

create table public.registry_publications (
 id uuid primary key default gen_random_uuid(),
 catalog_key text not null references public.registry_catalog_heads(catalog_key) on delete restrict,
 sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
 sync_job_fence bigint not null check(sync_job_fence>0),
 prior_version bigint not null check(prior_version>=0),
 published_version bigint not null check(published_version=prior_version+1),
 snapshot_id uuid not null unique references public.catalog_snapshots(id) on delete restrict,
 source_digest text not null check(source_digest ~ '^[0-9a-f]{64}$'),
 publisher_id uuid not null,
 published_at timestamptz not null default clock_timestamp(),
 unique(sync_job_id,sync_job_fence)
);

create table public.registry_catalog_outbox (
 id uuid primary key default gen_random_uuid(),
 catalog_key text not null,
 snapshot_id uuid not null references public.catalog_snapshots(id) on delete restrict,
 publication_version bigint not null check(publication_version>0),
 event_type text not null check(event_type in ('snapshot_published','route_revoked','route_control_changed')),
 event_digest text not null check(event_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 delivered_at timestamptz,
 unique(catalog_key,snapshot_id,event_type,event_digest),
 foreign key(catalog_key) references public.registry_catalog_heads(catalog_key) on delete restrict
);
create table public.registry_catalog_outbox_deliveries (
 outbox_id uuid not null references public.registry_catalog_outbox(id) on delete restrict,
 consumer_key text not null check(consumer_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 delivered_at timestamptz not null default clock_timestamp(),
 receipt_digest text not null check(receipt_digest ~ '^[0-9a-f]{64}$'),
 primary key(outbox_id,consumer_key)
);

do $$ begin
 if not exists(select 1 from pg_catalog.pg_roles where rolname='noitra_registry_scanner') then create role noitra_registry_scanner nologin noinherit; end if;
 if not exists(select 1 from pg_catalog.pg_roles where rolname='noitra_registry_publisher') then create role noitra_registry_publisher nologin noinherit; end if;
end $$;

create function private.enqueue_registry_control_outbox()
returns trigger language plpgsql security definer set search_path='' as $$
declare v_type text; v_digest text;
begin
 v_type:=case when new.action='revoke' then 'route_revoked' else 'route_control_changed' end;
 v_digest:=encode(extensions.digest(convert_to(new.id::text||'|'||new.deployment_revision_id::text||'|'||new.resulting_epoch::text||'|'||new.action||'|'||new.reason_code,'UTF8'),'sha256'),'hex');
 insert into public.registry_catalog_outbox(catalog_key,snapshot_id,publication_version,event_type,event_digest)
 select h.catalog_key,h.current_snapshot_id,h.version,v_type,v_digest from public.registry_catalog_heads h where h.current_snapshot_id is not null
 on conflict(catalog_key,snapshot_id,event_type,event_digest) do nothing;
 return new;
end $$;
create trigger registry_control_events_outbox after insert on public.registry_control_events for each row execute function private.enqueue_registry_control_outbox();
revoke all on function private.enqueue_registry_control_outbox() from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher,noitra_registry_operator;
alter function private.enqueue_registry_control_outbox() owner to noitra_rpc_owner;

grant usage on schema private to noitra_registry_scanner,noitra_registry_publisher;

create function private.enqueue_registry_sync_job(p_provider_id uuid,p_source_scope_digest text,p_slot_at timestamptz,p_ready_at timestamptz)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_job uuid; v_inserted boolean;
begin
 if p_provider_id is null or p_source_scope_digest is null or p_source_scope_digest !~ '^[0-9a-f]{64}$' or p_slot_at is null or p_ready_at is null or
    date_part('minute',p_slot_at at time zone 'UTC')<>0 or date_part('hour',p_slot_at at time zone 'UTC') not in (0,6,12,18) then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 if not exists(select 1 from public.registry_providers p join public.registry_source_manifests s on s.provider_id=p.id
   where p.id=p_provider_id and s.approval_state='approved' and s.coverage_scope_digest=p_source_scope_digest) then
  raise exception 'REGISTRY_SOURCE_NOT_APPROVED' using errcode='P0001';
 end if;
 insert into public.registry_sync_jobs(provider_id,source_scope_digest,slot_at,ready_at,state)
 values(p_provider_id,p_source_scope_digest,p_slot_at,p_ready_at,'ready')
 on conflict(provider_id,source_scope_digest,slot_at) do nothing returning id into v_job;
 v_inserted:=found;
 if not v_inserted then select id into v_job from public.registry_sync_jobs where provider_id=p_provider_id and source_scope_digest=p_source_scope_digest and slot_at=p_slot_at; end if;
 if v_inserted then insert into public.registry_sync_events(sync_job_id,fence,event_type) values(v_job,0,'queued'); end if;
 return v_job;
end $$;

create function private.claim_registry_sync_job(p_lease_owner uuid,p_lease_ms integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_job public.registry_sync_jobs%rowtype;
begin
 if p_lease_owner is null or p_lease_ms is null or p_lease_ms not between 1000 and 120000 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 with expired as (
  update public.registry_sync_jobs set state='failed',lease_owner=null,lease_until=null,last_error_code='LEASE_EXPIRED_MAX_ATTEMPTS',updated_at=clock_timestamp()
   where state='leased' and lease_until<=clock_timestamp() and attempts>=3 returning id,fence
 ) insert into public.registry_sync_events(sync_job_id,fence,event_type,reason_code)
  select id,fence,'lease_expired','LEASE_EXPIRED_MAX_ATTEMPTS' from expired;
 select j.* into v_job from public.registry_sync_jobs j
 where (j.state='ready' and j.ready_at<=clock_timestamp() and j.attempts<3) or (j.state='leased' and j.lease_until<=clock_timestamp() and j.attempts<3)
 order by j.ready_at,j.created_at,j.id for update skip locked limit 1;
 if not found then return null; end if;
 update public.registry_sync_jobs set state='leased',lease_owner=p_lease_owner,lease_until=clock_timestamp()+p_lease_ms*interval '1 millisecond',
  fence=fence+1,attempts=attempts+1,updated_at=clock_timestamp()
 where id=v_job.id returning * into v_job;
 insert into public.registry_sync_events(sync_job_id,fence,event_type,actor_id) values(v_job.id,v_job.fence,'claimed',p_lease_owner);
 return jsonb_build_object('jobId',v_job.id,'providerId',v_job.provider_id,'sourceScopeDigest',v_job.source_scope_digest,
  'slotAt',v_job.slot_at,'leaseOwner',v_job.lease_owner,'leaseUntil',v_job.lease_until,'fence',v_job.fence::text,'attempts',v_job.attempts);
end $$;

create function private.fail_registry_sync_job(p_job_id uuid,p_lease_owner uuid,p_fence bigint,p_error_code text,p_retry_delay_ms integer)
returns void language plpgsql security definer set search_path='' as $$
declare v_attempts integer;
begin
 if p_job_id is null or p_lease_owner is null or p_fence is null or p_fence<1 or p_error_code is null or p_error_code !~ '^[A-Z][A-Z0-9_]{0,63}$' or
    p_retry_delay_ms is null or p_retry_delay_ms not between 0 and 3600000 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 select attempts into v_attempts from public.registry_sync_jobs where id=p_job_id and state='leased' and lease_owner=p_lease_owner and fence=p_fence and lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 update public.registry_sync_jobs set state=case when v_attempts<3 and p_retry_delay_ms>0 then 'ready' else 'failed' end,
  ready_at=clock_timestamp()+p_retry_delay_ms*interval '1 millisecond',lease_owner=null,lease_until=null,last_error_code=p_error_code,updated_at=clock_timestamp()
 where id=p_job_id;
 insert into public.registry_sync_events(sync_job_id,fence,event_type,reason_code,actor_id)
 values(p_job_id,p_fence,case when v_attempts<3 and p_retry_delay_ms>0 then 'retry_scheduled' else 'failed' end,p_error_code,p_lease_owner);
end $$;

create function private.publish_registry_catalog(
 p_catalog_key text,p_expected_version bigint,p_revision text,p_source_digest text,p_expires_at timestamptz,p_policy_revision_id uuid,
 p_job_id uuid,p_lease_owner uuid,p_fence bigint,p_publisher_id uuid,p_partition_ids uuid[]
)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_head public.registry_catalog_heads%rowtype; v_job public.registry_sync_jobs%rowtype; v_snapshot uuid; v_next bigint; v_count integer; v_providers integer;
begin
 if p_catalog_key is null or p_catalog_key !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' or p_expected_version is null or p_expected_version<0 or
    p_revision is null or length(p_revision) not between 1 and 128 or p_source_digest is null or p_source_digest !~ '^[0-9a-f]{64}$' or
    p_expires_at is null or p_expires_at<=clock_timestamp() or p_policy_revision_id is null or p_job_id is null or p_lease_owner is null or
    p_fence is null or p_fence<1 or p_publisher_id is null or p_partition_ids is null or cardinality(p_partition_ids) not between 1 and 128 or
    array_position(p_partition_ids,null) is not null or (select count(distinct x) from unnest(p_partition_ids) x)<>cardinality(p_partition_ids) then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select j.* into v_job from public.registry_sync_jobs j where j.id=p_job_id and j.state='leased' and j.lease_owner=p_lease_owner and j.fence=p_fence and j.lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select count(*),count(distinct p.provider_id) into v_count,v_providers
  from unnest(p_partition_ids) x(id) join public.registry_provider_partitions p on p.id=x.id where p.completeness='complete' and p.completed_at<=clock_timestamp();
 if v_count<>cardinality(p_partition_ids) or v_providers<>v_count then raise exception 'PARTITION_SET_INVALID' using errcode='P0001'; end if;
 if exists(select 1 from unnest(p_partition_ids) x(id) join public.registry_provider_partitions p on p.id=x.id
  where not exists(select 1 from public.registry_partition_observations po join public.registry_observations o on o.id=po.observation_id
   where po.partition_id=p.id and o.provider_id=p.provider_id and o.scope_digest=p.scope_digest and o.source_type='inventory' and o.coverage_status='complete')) then
  raise exception 'COMPLETE_INVENTORY_EVIDENCE_REQUIRED' using errcode='P0001';
 end if;
 if not exists(select 1 from unnest(p_partition_ids) x(id) join public.registry_provider_partitions p on p.id=x.id
   where p.provider_id=v_job.provider_id and p.scope_digest=v_job.source_scope_digest) then raise exception 'JOB_PARTITION_MISSING' using errcode='P0001'; end if;
 if not exists(select 1 from public.policy_revisions p where p.id=p_policy_revision_id and p.state='approved') then raise exception 'POLICY_REVISION_UNAVAILABLE' using errcode='P0001'; end if;
 insert into public.registry_catalog_heads(catalog_key,current_snapshot_id,version) values(p_catalog_key,null,0) on conflict(catalog_key) do nothing;
 select h.* into v_head from public.registry_catalog_heads h where h.catalog_key=p_catalog_key for update;
 if v_head.version<>p_expected_version then raise exception 'CATALOG_HEAD_CONFLICT' using errcode='P0001'; end if;
 if v_head.current_snapshot_id is not null and exists(
  select 1 from public.catalog_snapshot_partitions old where old.catalog_snapshot_id=v_head.current_snapshot_id and not exists(
   select 1 from unnest(p_partition_ids) x(id) join public.registry_provider_partitions incoming on incoming.id=x.id where incoming.provider_id=old.provider_id
  )
 ) then raise exception 'PRIOR_PROVIDER_PARTITION_OMITTED' using errcode='P0001'; end if;
 if v_head.current_snapshot_id is not null and exists(
  select 1 from unnest(p_partition_ids) x(id) join public.registry_provider_partitions incoming on incoming.id=x.id
  where incoming.provider_id<>v_job.provider_id and not exists(
   select 1 from public.catalog_snapshot_partitions old where old.catalog_snapshot_id=v_head.current_snapshot_id and old.provider_id=incoming.provider_id and old.partition_id=incoming.id
  )
 ) then raise exception 'UNSCOPED_PROVIDER_PARTITION_CHANGE' using errcode='P0001'; end if;
 v_next:=v_head.version+1;
 insert into public.catalog_snapshots(revision,source_digest,published_at,expires_at,policy_revision_id,publication_sequence)
 values(p_revision,p_source_digest,clock_timestamp(),p_expires_at,p_policy_revision_id,v_next) returning id into v_snapshot;
 insert into public.route_controls(deployment_revision_id)
 select distinct d.id from unnest(p_partition_ids) x(id)
 join public.registry_partition_deployments pd on pd.partition_id=x.id
 join public.deployment_revisions d on d.id=pd.deployment_revision_id
 on conflict(deployment_revision_id) do nothing;
 insert into public.catalog_snapshot_partitions(catalog_snapshot_id,provider_id,partition_id,partition_digest)
 select v_snapshot,p.provider_id,p.id,p.partition_digest from unnest(p_partition_ids) x(id)
 join public.registry_provider_partitions p on p.id=x.id;
 update public.registry_catalog_heads set current_snapshot_id=v_snapshot,version=v_next,updated_at=clock_timestamp() where catalog_key=p_catalog_key;
 insert into public.registry_publications(catalog_key,sync_job_id,sync_job_fence,prior_version,published_version,snapshot_id,source_digest,publisher_id)
 values(p_catalog_key,p_job_id,p_fence,v_head.version,v_next,v_snapshot,p_source_digest,p_publisher_id);
 insert into public.registry_catalog_outbox(catalog_key,snapshot_id,publication_version,event_type,event_digest)
 values(p_catalog_key,v_snapshot,v_next,'snapshot_published',p_source_digest);
 update public.registry_sync_jobs set state='succeeded',lease_owner=null,lease_until=null,last_error_code=null,updated_at=clock_timestamp() where id=p_job_id;
 insert into public.registry_sync_events(sync_job_id,fence,event_type,actor_id) values(p_job_id,p_fence,'published',p_publisher_id);
 return jsonb_build_object('snapshotId',v_snapshot,'snapshotDigest',p_source_digest,'catalogKey',p_catalog_key,'version',v_next);
end $$;

create trigger registry_publications_append_only before update or delete on public.registry_publications for each row execute function private.reject_append_only_change();
create trigger registry_catalog_outbox_append_only before update or delete on public.registry_catalog_outbox for each row execute function private.reject_append_only_change();
create trigger registry_catalog_outbox_deliveries_append_only before update or delete on public.registry_catalog_outbox_deliveries for each row execute function private.reject_append_only_change();

alter table public.registry_catalog_heads enable row level security;
alter table public.registry_publications enable row level security;
alter table public.registry_catalog_outbox enable row level security;
alter table public.registry_catalog_outbox_deliveries enable row level security;
revoke all on public.registry_catalog_heads,public.registry_publications,public.registry_catalog_outbox,public.registry_catalog_outbox_deliveries from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_publisher;
revoke all on public.catalog_snapshots from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert on public.catalog_snapshots to noitra_rpc_owner;
grant select,insert,update on public.registry_catalog_heads,public.registry_publications,public.registry_catalog_outbox,public.registry_catalog_outbox_deliveries to noitra_rpc_owner;

revoke all on function private.enqueue_registry_sync_job(uuid,text,timestamptz,timestamptz) from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_publisher;
revoke all on function private.claim_registry_sync_job(uuid,integer) from public,anon,authenticated,noitra_web,noitra_registry_publisher;
revoke all on function private.fail_registry_sync_job(uuid,uuid,bigint,text,integer) from public,anon,authenticated,noitra_web,noitra_registry_publisher;
revoke all on function private.publish_registry_catalog(text,bigint,text,text,timestamptz,uuid,uuid,uuid,bigint,uuid,uuid[]) from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner;
grant execute on function private.enqueue_registry_sync_job(uuid,text,timestamptz,timestamptz) to noitra_registry_scanner;
grant execute on function private.claim_registry_sync_job(uuid,integer) to noitra_registry_scanner;
grant execute on function private.fail_registry_sync_job(uuid,uuid,bigint,text,integer) to noitra_registry_scanner;
grant execute on function private.publish_registry_catalog(text,bigint,text,text,timestamptz,uuid,uuid,uuid,bigint,uuid,uuid[]) to noitra_registry_publisher;

alter function private.enqueue_registry_sync_job(uuid,text,timestamptz,timestamptz) owner to noitra_rpc_owner;
alter function private.claim_registry_sync_job(uuid,integer) owner to noitra_rpc_owner;
alter function private.fail_registry_sync_job(uuid,uuid,bigint,text,integer) owner to noitra_rpc_owner;
alter function private.publish_registry_catalog(text,bigint,text,text,timestamptz,uuid,uuid,uuid,bigint,uuid,uuid[]) owner to noitra_rpc_owner;
