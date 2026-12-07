-- Fenced claim, renewal, completion and retry commands for private Storage deletion tasks.
begin;

create function private.claim_intake_storage_deletion(p_worker uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_task private.intake_storage_deletions%rowtype;
 v_attachment private.attachments%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
begin
 if p_worker is null then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 v_now:=clock_timestamp();
 select d.* into v_task from private.intake_storage_deletions d
  where (d.state='ready' and d.ready_at<=v_now)
   or (d.state='leased' and d.lease_until<=v_now)
  order by d.ready_at,d.workspace_id,d.id
  limit 1 for update skip locked;
 if not found then return null; end if;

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

create function private.renew_intake_storage_deletion(p_workspace uuid,p_deletion uuid,p_worker uuid,p_fence bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_task private.intake_storage_deletions%rowtype;
 v_attachment private.attachments%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
 v_lease_until timestamptz;
begin
 if p_workspace is null or p_deletion is null or p_worker is null or p_fence is null then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select d.* into v_task from private.intake_storage_deletions d
  where d.workspace_id=p_workspace and d.id=p_deletion for update;
 v_now:=clock_timestamp();
 if not found or v_task.state<>'leased' or v_task.lease_owner<>p_worker or v_task.lease_fence<>p_fence
  or v_task.lease_until<=v_now then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=v_task.attachment_id;
 if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
 select l.* into v_limits from private.intake_policy_limits l
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 v_lease_until:=v_now+make_interval(secs=>v_limits.receiving_lease_seconds);
 update private.intake_storage_deletions set lease_until=v_lease_until
  where workspace_id=p_workspace and id=p_deletion;
 return jsonb_build_object('schemaVersion',1,'leaseUntil',v_lease_until,'fence',p_fence::text);
end $$;

create function private.complete_intake_storage_deletion(p_workspace uuid,p_deletion uuid,p_worker uuid,p_fence bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_task private.intake_storage_deletions%rowtype;
 v_now timestamptz;
begin
 if p_workspace is null or p_deletion is null or p_worker is null or p_fence is null then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select d.* into v_task from private.intake_storage_deletions d
  where d.workspace_id=p_workspace and d.id=p_deletion for update;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if v_task.state='completed' then return jsonb_build_object('schemaVersion',1,'state','completed'); end if;
 v_now:=clock_timestamp();
 if v_task.state<>'leased' or v_task.lease_owner<>p_worker or v_task.lease_fence<>p_fence
  or v_task.lease_until<=v_now then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 update private.intake_storage_deletions set state='completed',lease_owner=null,lease_until=null,completed_at=v_now
  where workspace_id=p_workspace and id=p_deletion;
 update private.upload_attempts set state='deleted',lease_owner=null,lease_until=null,completed_at=v_now
  where workspace_id=p_workspace and attachment_id=v_task.attachment_id and object_key=v_task.object_key
   and state='delete_pending';
 return jsonb_build_object('schemaVersion',1,'state','completed');
end $$;

create function private.fail_intake_storage_deletion(
 p_workspace uuid,p_deletion uuid,p_worker uuid,p_fence bigint,p_failure_code text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_task private.intake_storage_deletions%rowtype;
 v_attachment private.attachments%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
begin
 if p_workspace is null or p_deletion is null or p_worker is null or p_fence is null
  or p_failure_code is null or p_failure_code !~ '^[A-Z][A-Z0-9_]{0,79}$' then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select d.* into v_task from private.intake_storage_deletions d
  where d.workspace_id=p_workspace and d.id=p_deletion for update;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if v_task.state='completed' then return jsonb_build_object('schemaVersion',1,'state','completed'); end if;
 v_now:=clock_timestamp();
 if v_task.state<>'leased' or v_task.lease_owner<>p_worker or v_task.lease_fence<>p_fence
  or v_task.lease_until<=v_now then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=v_task.attachment_id;
 if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
 select l.* into v_limits from private.intake_policy_limits l
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 update private.intake_storage_deletions set state='ready',ready_at=v_now+make_interval(secs=>v_limits.receiving_lease_seconds),
  lease_owner=null,lease_until=null,last_failure_code=p_failure_code
  where workspace_id=p_workspace and id=p_deletion;
 return jsonb_build_object('schemaVersion',1,'state','retry_scheduled','attempts',v_task.attempts);
end $$;

revoke all on function private.claim_intake_storage_deletion(uuid) from public,anon,authenticated,noitra_web;
revoke all on function private.renew_intake_storage_deletion(uuid,uuid,uuid,bigint) from public,anon,authenticated,noitra_web;
revoke all on function private.complete_intake_storage_deletion(uuid,uuid,uuid,bigint) from public,anon,authenticated,noitra_web;
revoke all on function private.fail_intake_storage_deletion(uuid,uuid,uuid,bigint,text) from public,anon,authenticated,noitra_web;
grant execute on function private.claim_intake_storage_deletion(uuid) to noitra_worker;
grant execute on function private.renew_intake_storage_deletion(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.complete_intake_storage_deletion(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.fail_intake_storage_deletion(uuid,uuid,uuid,bigint,text) to noitra_worker;

alter function private.claim_intake_storage_deletion(uuid) owner to noitra_rpc_owner;
alter function private.renew_intake_storage_deletion(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.complete_intake_storage_deletion(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.fail_intake_storage_deletion(uuid,uuid,uuid,bigint,text) owner to noitra_rpc_owner;

commit;
