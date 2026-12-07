-- Idempotent owner removal revokes future reads and fences active intake work.
begin;
grant references (workspace_id,id,owner_id) on private.attachments to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.intake_attachment_removal_requests (
  workspace_id uuid not null,
  attachment_id uuid not null,
  owner_id uuid not null,
  key_digest text not null check (key_digest ~ '^[0-9a-f]{64}$'),
  expected_access_epoch bigint not null check (expected_access_epoch > 0),
  result jsonb not null check (jsonb_typeof(result)='object'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,attachment_id,owner_id,key_digest),
  foreign key (workspace_id,attachment_id,owner_id)
    references private.attachments(workspace_id,id,owner_id) on delete restrict
);
alter table private.intake_attachment_removal_requests enable row level security;
revoke all on private.intake_attachment_removal_requests from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert on private.intake_attachment_removal_requests to noitra_rpc_owner;

create function private.remove_intake_attachment(
  p_actor uuid,p_workspace uuid,p_attachment uuid,p_expected_access_epoch bigint,p_idempotency_key text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_attachment private.attachments%rowtype;
  v_membership_role text;
  v_key_digest text;
  v_existing private.intake_attachment_removal_requests%rowtype;
  v_reservation private.intake_quota_reservations%rowtype;
  v_counter_count integer;
  v_rows integer;
  v_next_epoch bigint;
  v_result jsonb;
  v_deletion_queued boolean;
begin
  if p_actor is null or p_workspace is null or p_attachment is null or p_expected_access_epoch is null
     or p_expected_access_epoch < 1 or p_idempotency_key is null
     or octet_length(p_idempotency_key) not between 8 and 180 or p_idempotency_key ~ '[[:cntrl:]]' then
    raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;
  v_key_digest:=encode(extensions.digest(convert_to(p_idempotency_key,'UTF8'),'sha256'),'hex');
  perform 1 from public.workspaces w where w.id=p_workspace and w.state='active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  select m.role into v_membership_role from public.memberships m
   where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share;
  if v_membership_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;

  -- Match worker lock order: intake job first, attachment second.
  perform 1 from private.attachments a
   where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor;
  if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  perform 1 from private.intake_jobs j
   where j.workspace_id=p_workspace and j.attachment_id=p_attachment and j.state in ('ready','leased')
   order by j.id for update;
  select a.* into v_attachment from private.attachments a
   where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor for update;
  if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;

  select r.* into v_existing from private.intake_attachment_removal_requests r
   where r.workspace_id=p_workspace and r.attachment_id=p_attachment and r.owner_id=p_actor
     and r.key_digest=v_key_digest for update;
  if found then
    if v_existing.expected_access_epoch<>p_expected_access_epoch then
      raise exception 'IDEMPOTENCY_CONFLICT' using errcode='P0001';
    end if;
    return v_existing.result;
  end if;
  if v_attachment.access_epoch<>p_expected_access_epoch then
    raise exception 'ATTACHMENT_REVISION_CONFLICT' using errcode='P0001';
  end if;
  if v_attachment.state='purged' then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_attachment.access_epoch=9223372036854775807 then
    raise exception 'ATTACHMENT_ACCESS_EPOCH_EXHAUSTED' using errcode='P0001';
  end if;

  v_next_epoch:=v_attachment.access_epoch+1;
  if v_attachment.state<>'revoked' then
    update private.attachments set state='revoked',access_epoch=v_next_epoch
     where workspace_id=p_workspace and id=p_attachment;

    with cancelled as (
      update private.intake_jobs set state='cancelled',lease_owner=null,lease_until=null,
        lease_fence=lease_fence+1,completed_at=clock_timestamp()
       where workspace_id=p_workspace and attachment_id=p_attachment and state in ('ready','leased')
       returning workspace_id,id,attachment_id,lease_fence
    )
    insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence,reason_code)
    select workspace_id,id,attachment_id,'cancelled',lease_fence,'ATTACHMENT_REVOKED' from cancelled;

    insert into private.intake_storage_deletions(workspace_id,attachment_id,storage_bucket,object_key,reason,state)
    select p_workspace,p_attachment,'noitra-input-originals',u.object_key,'revoked_attachment','ready'
      from private.upload_attempts u where u.workspace_id=p_workspace and u.attachment_id=p_attachment
    union
    select p_workspace,p_attachment,'noitra-input-derived',r.internal_ref,'revoked_attachment','ready'
      from private.representations r where r.workspace_id=p_workspace and r.attachment_id=p_attachment
    union
    select p_workspace,p_attachment,'noitra-input-derived',r.line_map_ref,'revoked_attachment','ready'
      from private.representations r where r.workspace_id=p_workspace and r.attachment_id=p_attachment and r.line_map_ref is not null
    union
    select p_workspace,p_attachment,'noitra-input-derived',av.workspace_id::text||'/'||av.attachment_id::text||'/'||av.version_id::text||'/'||av.version_id::text,'revoked_attachment','ready'
      from private.artifact_versions av where av.workspace_id=p_workspace and av.attachment_id=p_attachment
    union
    select p_workspace,p_attachment,'noitra-input-derived',av.workspace_id::text||'/'||av.attachment_id::text||'/'||av.version_id::text||'/'||av.version_id::text||'.line-map','revoked_attachment','ready'
      from private.artifact_versions av where av.workspace_id=p_workspace and av.attachment_id=p_attachment
    on conflict (storage_bucket,object_key) do nothing;

    select q.* into v_reservation from private.intake_quota_reservations q
     where q.workspace_id=p_workspace and q.attachment_id=p_attachment for update;
    if not found then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;
    if v_reservation.state in ('held','stored') then
      perform 1 from private.intake_quota_counters c
       where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
         and ((c.scope_kind='principal' and c.scope_id=p_actor) or (c.scope_kind='workspace' and c.scope_id=p_workspace))
       order by c.scope_kind,c.scope_id for update;
      select count(*) into v_counter_count from private.intake_quota_counters c
       where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
         and ((c.scope_kind='principal' and c.scope_id=p_actor) or (c.scope_kind='workspace' and c.scope_id=p_workspace));
      if v_counter_count<>2 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;
      if v_reservation.state='held' then
        update private.intake_quota_counters c set active_uploads=active_uploads-1,
          in_flight_bytes=in_flight_bytes-v_reservation.expected_bytes,
          reserved_stored_bytes=reserved_stored_bytes-v_reservation.expected_bytes,revision=revision+1,updated_at=clock_timestamp()
         where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
           and ((c.scope_kind='principal' and c.scope_id=p_actor) or (c.scope_kind='workspace' and c.scope_id=p_workspace))
           and c.active_uploads>=1 and c.in_flight_bytes>=v_reservation.expected_bytes
           and c.reserved_stored_bytes>=v_reservation.expected_bytes;
      else
        update private.intake_quota_counters c set stored_bytes=stored_bytes-v_reservation.expected_bytes,
          revision=revision+1,updated_at=clock_timestamp()
         where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
           and ((c.scope_kind='principal' and c.scope_id=p_actor) or (c.scope_kind='workspace' and c.scope_id=p_workspace))
           and c.stored_bytes>=v_reservation.expected_bytes;
      end if;
      get diagnostics v_rows=row_count;
      if v_rows<>2 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;
      update private.intake_quota_reservations set state='released',updated_at=clock_timestamp()
       where workspace_id=p_workspace and attachment_id=p_attachment;
    end if;
  elsif v_attachment.state='revoked' then
    v_next_epoch:=v_attachment.access_epoch;
  end if;

  select exists(select 1 from private.intake_storage_deletions d
   where d.workspace_id=p_workspace and d.attachment_id=p_attachment and d.reason='revoked_attachment'
    and d.state<>'completed') into v_deletion_queued;
  v_result:=jsonb_build_object('schemaVersion',1,'attachmentId',p_attachment,'state','revoked',
    'accessEpoch',v_next_epoch::text,'deletionQueued',v_deletion_queued);
  insert into private.intake_attachment_removal_requests(workspace_id,attachment_id,owner_id,key_digest,
    expected_access_epoch,result) values(p_workspace,p_attachment,p_actor,v_key_digest,p_expected_access_epoch,v_result);
  return v_result;
end
$$;

revoke all on function private.remove_intake_attachment(uuid,uuid,uuid,bigint,text) from public,anon,authenticated,noitra_worker;
grant execute on function private.remove_intake_attachment(uuid,uuid,uuid,bigint,text) to noitra_web;
reset role;
commit;
