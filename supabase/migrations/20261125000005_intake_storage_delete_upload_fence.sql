-- Do not delete an upload object while a fenced upload lease may still write it.
begin;
set local role noitra_rpc_owner;

create or replace function private.claim_intake_storage_deletion(p_worker uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_task private.intake_storage_deletions%rowtype;
 v_attachment private.attachments%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
 v_active_until timestamptz;
begin
 if p_worker is null then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 v_now:=clock_timestamp();
 select d.* into v_task from private.intake_storage_deletions d
  where ((d.state='ready' and d.ready_at<=v_now)
   or (d.state='leased' and d.lease_until<=v_now))
   and not exists (
    select 1 from private.upload_attempts u
     where u.workspace_id=d.workspace_id and u.attachment_id=d.attachment_id
      and u.object_key=d.object_key and u.state in ('receiving','prepared')
      and u.lease_until>v_now
   )
  order by d.ready_at,d.workspace_id,d.id
  limit 1 for update skip locked;
 if not found then return null; end if;

 -- Renewal serializes on the attempt row. Lock and recheck after selecting the
 -- deletion task so a lease renewed concurrently cannot be mistaken as expired.
 perform 1 from private.upload_attempts u
  where u.workspace_id=v_task.workspace_id and u.attachment_id=v_task.attachment_id
   and u.object_key=v_task.object_key and u.state in ('receiving','prepared')
  order by u.id for update;
 select max(u.lease_until) into v_active_until from private.upload_attempts u
  where u.workspace_id=v_task.workspace_id and u.attachment_id=v_task.attachment_id
   and u.object_key=v_task.object_key and u.state in ('receiving','prepared') and u.lease_until>clock_timestamp();
 if v_active_until is not null then
  update private.intake_storage_deletions set ready_at=v_active_until
   where workspace_id=v_task.workspace_id and id=v_task.id and state in ('ready','leased');
  return null;
 end if;

 select a.* into v_attachment from private.attachments a
  where a.workspace_id=v_task.workspace_id and a.id=v_task.attachment_id;
 if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
 select l.* into v_limits from private.intake_policy_limits l
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;

 update private.intake_storage_deletions set state='leased',lease_owner=p_worker,
  lease_fence=lease_fence+1,lease_until=v_now+make_interval(secs=>v_limits.receiving_lease_seconds),
  attempts=attempts+1
 where workspace_id=v_task.workspace_id and id=v_task.id
  and (state='ready' or (state='leased' and lease_until<=v_now)) returning * into v_task;
 if not found then return null; end if;
 return jsonb_build_object('schemaVersion',1,'workspaceId',v_task.workspace_id,'attachmentId',v_task.attachment_id,
  'deletionId',v_task.id,'bucket',v_task.storage_bucket,'objectKey',v_task.object_key,
  'fence',v_task.lease_fence::text,'leaseUntil',v_task.lease_until);
end $$;

alter function private.claim_intake_storage_deletion(uuid) owner to noitra_rpc_owner;
revoke all on function private.claim_intake_storage_deletion(uuid) from public,anon,authenticated,noitra_web;
grant execute on function private.claim_intake_storage_deletion(uuid) to noitra_worker;
reset role;
commit;
