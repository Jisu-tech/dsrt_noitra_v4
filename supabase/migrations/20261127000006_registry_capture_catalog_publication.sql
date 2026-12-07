begin;

-- Publish only from the separately leased publication job created by a completed capture.
-- The scan lease is already closed at this point and must never be reacquired to publish.
create function private.publish_registry_capture_catalog_v1(
 p_publication_job_id uuid,p_lease_owner uuid,p_fence bigint,
 p_catalog_key text,p_expected_version bigint,p_revision text,p_expires_at timestamptz,
 p_policy_revision_id uuid,p_partition_ids uuid[]
)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_publication public.registry_publication_jobs%rowtype;
 v_completion public.registry_scan_completions%rowtype;
 v_head public.registry_catalog_heads%rowtype;
 v_snapshot uuid;
 v_next bigint;
 v_count integer;
 v_providers integer;
 v_source_digest text;
 v_publication_digest text;
begin
 if p_publication_job_id is null or p_lease_owner is null or p_fence is null or p_fence<1
  or p_catalog_key is null or p_catalog_key !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
  or p_expected_version is null or p_expected_version<0
  or p_revision is null or length(p_revision) not between 1 and 128
  or p_expires_at is null or p_expires_at<=clock_timestamp() or p_policy_revision_id is null
  or p_partition_ids is null or cardinality(p_partition_ids) not between 1 and 128
  or array_position(p_partition_ids,null) is not null
  or (select count(distinct x) from unnest(p_partition_ids) x)<>cardinality(p_partition_ids) then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select * into v_publication from public.registry_publication_jobs j
  where j.id=p_publication_job_id and j.state='leased' and j.lease_owner=p_lease_owner
   and j.fence=p_fence and j.lease_until>clock_timestamp() for update;
 if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select * into v_completion from public.registry_scan_completions c
  where c.sync_job_id=v_publication.sync_job_id and c.scan_fence=v_publication.scan_fence for share;
 if not found then raise exception 'REGISTRY_SCAN_COMPLETION_MISSING' using errcode='P0001'; end if;
 v_source_digest:=v_completion.source_digest;
 select count(*),count(distinct p.provider_id) into v_count,v_providers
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
    and not exists(
     select 1 from public.registry_partition_observations po
      join public.registry_observations o on o.id=po.observation_id
      join public.registry_staging_pages sp on sp.observation_id=o.id
     where po.partition_id=p.id and o.provider_id=v_completion.provider_id
      and o.scope_digest=v_completion.source_scope_digest and o.source_type='inventory'
      and o.coverage_status='complete' and sp.sync_job_id=v_completion.sync_job_id
      and sp.fence=v_completion.scan_fence and sp.response_digest=o.captured_payload_digest)) then
  raise exception 'CURRENT_CAPTURE_INVENTORY_EVIDENCE_REQUIRED' using errcode='P0001';
 end if;
 if not exists(select 1 from public.policy_revisions p where p.id=p_policy_revision_id and p.state='approved') then
  raise exception 'POLICY_REVISION_UNAVAILABLE' using errcode='P0001';
 end if;
 select encode(extensions.digest(convert_to(jsonb_build_object(
   'schemaVersion',1,'scanSourceDigest',v_source_digest,
   'partitions',coalesce((select jsonb_agg(jsonb_build_array(p.provider_id,p.id,p.partition_digest) order by p.provider_id)
     from unnest(p_partition_ids) x(id) join public.registry_provider_partitions p on p.id=x.id),'[]'::jsonb)
  )::text,'UTF8'),'sha256'),'hex') into v_publication_digest;
 insert into public.registry_catalog_heads(catalog_key,current_snapshot_id,version)
  values(p_catalog_key,null,0) on conflict(catalog_key) do nothing;
 select * into v_head from public.registry_catalog_heads h where h.catalog_key=p_catalog_key for update;
 if v_head.version<>p_expected_version then raise exception 'CATALOG_HEAD_CONFLICT' using errcode='P0001'; end if;
 if v_head.current_snapshot_id is not null and exists(
  select 1 from public.catalog_snapshot_partitions old
   where old.catalog_snapshot_id=v_head.current_snapshot_id and not exists(
    select 1 from unnest(p_partition_ids) x(id)
     join public.registry_provider_partitions incoming on incoming.id=x.id
     where incoming.provider_id=old.provider_id)) then
  raise exception 'PRIOR_PROVIDER_PARTITION_OMITTED' using errcode='P0001';
 end if;
 if v_head.current_snapshot_id is not null and exists(
  select 1 from unnest(p_partition_ids) x(id)
   join public.registry_provider_partitions incoming on incoming.id=x.id
   where incoming.provider_id<>v_completion.provider_id and not exists(
    select 1 from public.catalog_snapshot_partitions old
     where old.catalog_snapshot_id=v_head.current_snapshot_id
      and old.provider_id=incoming.provider_id and old.partition_id=incoming.id)) then
  raise exception 'UNSCOPED_PROVIDER_PARTITION_CHANGE' using errcode='P0001';
 end if;
 v_next:=v_head.version+1;
 insert into public.catalog_snapshots(revision,source_digest,published_at,expires_at,policy_revision_id,publication_sequence)
  values(p_revision,v_publication_digest,clock_timestamp(),p_expires_at,p_policy_revision_id,v_next)
  returning id into v_snapshot;
 insert into public.route_controls(deployment_revision_id)
  select distinct d.id from unnest(p_partition_ids) x(id)
   join public.registry_partition_deployments pd on pd.partition_id=x.id
   join public.deployment_revisions d on d.id=pd.deployment_revision_id
  on conflict(deployment_revision_id) do nothing;
 insert into public.catalog_snapshot_partitions(catalog_snapshot_id,provider_id,partition_id,partition_digest)
  select v_snapshot,p.provider_id,p.id,p.partition_digest from unnest(p_partition_ids) x(id)
   join public.registry_provider_partitions p on p.id=x.id;
 update public.registry_catalog_heads set current_snapshot_id=v_snapshot,version=v_next,updated_at=clock_timestamp()
  where catalog_key=p_catalog_key;
 insert into public.registry_publications(catalog_key,sync_job_id,sync_job_fence,prior_version,published_version,snapshot_id,source_digest,publisher_id)
  values(p_catalog_key,v_completion.sync_job_id,v_completion.scan_fence,v_head.version,v_next,v_snapshot,v_publication_digest,p_lease_owner);
 insert into public.registry_catalog_outbox(catalog_key,snapshot_id,publication_version,event_type,event_digest)
  values(p_catalog_key,v_snapshot,v_next,'snapshot_published',v_publication_digest);
 update public.registry_publication_jobs set state='succeeded',lease_owner=null,lease_until=null,
  last_error_code=null,updated_at=clock_timestamp() where id=p_publication_job_id;
 insert into public.registry_publication_job_events(publication_job_id,fence,event_type,actor_id)
  values(p_publication_job_id,p_fence,'succeeded',p_lease_owner);
 insert into public.registry_sync_events(sync_job_id,fence,event_type,actor_id)
  values(v_completion.sync_job_id,v_completion.scan_fence,'published',p_lease_owner);
 return jsonb_build_object('schemaVersion',1,'publicationJobId',p_publication_job_id,
  'syncJobId',v_completion.sync_job_id,'scanFence',v_completion.scan_fence::text,
  'snapshotId',v_snapshot,'snapshotDigest',v_publication_digest,'catalogKey',p_catalog_key,'version',v_next);
end $$;

alter function private.publish_registry_capture_catalog_v1(uuid,uuid,bigint,text,bigint,text,timestamptz,uuid,uuid[])
 owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.publish_registry_capture_catalog_v1(uuid,uuid,bigint,text,bigint,text,timestamptz,uuid,uuid[])
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,noitra_registry_operator;
grant execute on function private.publish_registry_capture_catalog_v1(uuid,uuid,bigint,text,bigint,text,timestamptz,uuid,uuid[])
 to noitra_registry_publisher;
commit;
