begin;

set local role postgres;

-- Keep the legacy association for existing records, but do not require it for
-- new deployment revisions. Route authority is established by exact published
-- snapshot membership below, never by this legacy column.
alter table public.deployment_revisions
  alter column catalog_snapshot_id drop not null;
comment on column public.deployment_revisions.catalog_snapshot_id is
  'Legacy association retained for existing rows only. Current route eligibility is established by exact published catalog_snapshot_partitions and eligible registry_partition_deployments membership.';

grant select on public.registry_publications, public.registry_catalog_heads,
  public.catalog_snapshot_partitions, public.registry_provider_partitions,
  public.registry_partition_deployments to noitra_rpc_owner;

set local role noitra_rpc_owner;

-- The exact replacement guards prevent this migration from silently editing a
-- function whose reviewed source has changed since this migration was authored.
do $migration$
declare
  v_item record;
  v_definition text;
  v_count integer;
begin
  for v_item in
    select * from (values
      (
        'private.read_work_quote_route_authority(uuid,uuid,text)',
        $old$and deployment.catalog_snapshot_id = v_catalog_snapshot_id$old$,
        $new$and exists (
         select 1
           from public.catalog_snapshot_partitions snapshot_partition
           join public.registry_provider_partitions provider_partition
             on provider_partition.id = snapshot_partition.partition_id
            and provider_partition.provider_id = snapshot_partition.provider_id
            and provider_partition.completeness = 'complete'
            and provider_partition.partition_digest = snapshot_partition.partition_digest
           join public.registry_partition_deployments partition_deployment
             on partition_deployment.partition_id = provider_partition.id
            and partition_deployment.deployment_revision_id = deployment.id
            and partition_deployment.capability_revision_id = deployment.capability_revision_id
            and partition_deployment.selection_state = 'eligible'
          where snapshot_partition.catalog_snapshot_id = v_catalog_snapshot_id
            and snapshot_partition.provider_id = deployment.registry_provider_id
       )$new$
      ),
      (
        'private.read_execution_provider_endpoint_source(uuid,uuid,uuid,bigint)',
        $old$join public.catalog_snapshots catalog on catalog.id = deployment.catalog_snapshot_id$old$,
        $new$join public.catalog_snapshots catalog on catalog.id = (quote.pins#>>'{routeAdmissionPins,catalogSnapshotId}')::uuid$new$
      ),
      (
        'private.read_execution_provider_endpoint_source(uuid,uuid,uuid,bigint)',
        $old$and quote.pins#>>'{routeAdmissionPins,catalogSnapshotId}' = catalog.id::text
    join public.policy_revisions policy$old$,
        $new$and quote.pins#>>'{routeAdmissionPins,catalogSnapshotId}' = catalog.id::text
      and exists (
        select 1
          from public.catalog_snapshot_partitions snapshot_partition
          join public.registry_provider_partitions provider_partition
            on provider_partition.id = snapshot_partition.partition_id
           and provider_partition.provider_id = snapshot_partition.provider_id
           and provider_partition.completeness = 'complete'
           and provider_partition.partition_digest = snapshot_partition.partition_digest
          join public.registry_partition_deployments partition_deployment
            on partition_deployment.partition_id = provider_partition.id
           and partition_deployment.deployment_revision_id = deployment.id
           and partition_deployment.capability_revision_id = node.capability_revision_id
           and partition_deployment.selection_state = 'eligible'
         where snapshot_partition.catalog_snapshot_id = catalog.id
           and snapshot_partition.provider_id = deployment.registry_provider_id
      )
    join public.policy_revisions policy$new$
      ),
      (
        'private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)',
        $old$join public.catalog_snapshots catalog on catalog.id=d.catalog_snapshot_id$old$,
        $new$join public.catalog_snapshots catalog on catalog.id=(q.pins#>>'{routeAdmissionPins,catalogSnapshotId}')::uuid$new$
      ),
      (
        'private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)',
        $old$and q.pins#>>'{routeAdmissionPins,catalogSnapshotId}'=catalog.id::text
    join public.registry_endpoint_configs endpoint$old$,
        $new$and q.pins#>>'{routeAdmissionPins,catalogSnapshotId}'=catalog.id::text
      and exists (
        select 1
          from public.catalog_snapshot_partitions snapshot_partition
          join public.registry_provider_partitions provider_partition
            on provider_partition.id = snapshot_partition.partition_id
           and provider_partition.provider_id = snapshot_partition.provider_id
           and provider_partition.completeness = 'complete'
           and provider_partition.partition_digest = snapshot_partition.partition_digest
          join public.registry_partition_deployments partition_deployment
            on partition_deployment.partition_id = provider_partition.id
           and partition_deployment.deployment_revision_id = d.id
           and partition_deployment.capability_revision_id = n.capability_revision_id
           and partition_deployment.selection_state = 'eligible'
         where snapshot_partition.catalog_snapshot_id = catalog.id
           and snapshot_partition.provider_id = d.registry_provider_id
      )
    join public.registry_endpoint_configs endpoint$new$
      ),
      (
        'private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)',
        $old$join public.catalog_snapshots catalog on catalog.id=d.catalog_snapshot_id$old$,
        $new$join public.catalog_snapshots catalog on catalog.id=(v_quote.pins#>>'{routeAdmissionPins,catalogSnapshotId}')::uuid$new$
      ),
      (
        'private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)',
        $old$and catalog.expires_at>v_now
   where d.id=$old$,
        $new$and catalog.expires_at>v_now
     and exists (
       select 1
         from public.catalog_snapshot_partitions snapshot_partition
         join public.registry_provider_partitions provider_partition
           on provider_partition.id = snapshot_partition.partition_id
          and provider_partition.provider_id = snapshot_partition.provider_id
          and provider_partition.completeness = 'complete'
          and provider_partition.partition_digest = snapshot_partition.partition_digest
         join public.registry_partition_deployments partition_deployment
           on partition_deployment.partition_id = provider_partition.id
          and partition_deployment.deployment_revision_id = d.id
          and partition_deployment.capability_revision_id = d.capability_revision_id
          and partition_deployment.selection_state = 'eligible'
        where snapshot_partition.catalog_snapshot_id = catalog.id
          and snapshot_partition.provider_id = d.registry_provider_id
     )
   where d.id=$new$
      ),
      (
        'private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)',
        $old$join public.catalog_snapshots snapshot on snapshot.id = d.catalog_snapshot_id$old$,
        $new$join public.catalog_snapshots snapshot on snapshot.policy_revision_id = p_policy_revision_id$new$
      ),
      (
        'private.issue_managed_pool_grant(uuid,uuid,uuid,text,uuid,text,text[],text[],text,timestamptz,timestamptz,text,uuid)',
        $old$not exists(select 1 from public.deployment_revisions d join public.catalog_snapshots c
        on c.id=d.catalog_snapshot_id where d.id=p_deployment_revision_id
          and d.lifecycle_state in ('verified','active')
          and d.policy_revision_id=p_policy_revision_id
          and c.policy_revision_id=p_policy_revision_id
          and c.expires_at>clock_timestamp())$old$,
        $new$not exists(select 1 from public.deployment_revisions d
        where d.id=p_deployment_revision_id
          and d.lifecycle_state in ('verified','active')
          and d.policy_revision_id=p_policy_revision_id
          and exists (
            select 1
              from public.catalog_snapshots c
              join public.registry_publications publication on publication.snapshot_id=c.id
                and publication.source_digest=c.source_digest
              join public.registry_catalog_heads catalog_head on catalog_head.catalog_key=publication.catalog_key
                and catalog_head.current_snapshot_id=c.id
              join public.catalog_snapshot_partitions snapshot_partition
                on snapshot_partition.catalog_snapshot_id=c.id
                and snapshot_partition.provider_id=d.registry_provider_id
              join public.registry_provider_partitions provider_partition
                on provider_partition.id=snapshot_partition.partition_id
                and provider_partition.provider_id=snapshot_partition.provider_id
                and provider_partition.completeness='complete'
                and provider_partition.partition_digest=snapshot_partition.partition_digest
              join public.registry_partition_deployments partition_deployment
                on partition_deployment.partition_id=provider_partition.id
                and partition_deployment.deployment_revision_id=d.id
                and partition_deployment.capability_revision_id=d.capability_revision_id
                and partition_deployment.selection_state='eligible'
             where c.policy_revision_id=p_policy_revision_id
               and c.expires_at>clock_timestamp()
          ))$new$
      )
    ) as replacements(signature, old_text, new_text)
  loop
    if to_regprocedure(v_item.signature) is null then
      raise exception 'SNAPSHOT_MEMBERSHIP_FUNCTION_MISSING:%', v_item.signature using errcode='55000';
    end if;
    v_definition := replace(
      pg_catalog.pg_get_functiondef(to_regprocedure(v_item.signature)),
      chr(13) || chr(10), chr(10)
    );
    v_count := (length(v_definition) - length(replace(v_definition, v_item.old_text, ''))) / length(v_item.old_text);
    if v_count <> 1 then
      raise exception 'SNAPSHOT_MEMBERSHIP_SOURCE_MISMATCH:%:%', v_item.signature, v_count using errcode='55000';
    end if;
    execute replace(v_definition, v_item.old_text, v_item.new_text);
  end loop;
end
$migration$;

reset role;
commit;
