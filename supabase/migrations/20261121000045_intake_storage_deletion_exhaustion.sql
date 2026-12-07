-- Bound private Storage cleanup retries and preserve exhausted work for operators.
begin;

alter table private.intake_policy_limits
  add column storage_deletion_max_attempts integer not null default 5
    check(storage_deletion_max_attempts between 1 and 20);

alter table private.intake_storage_deletions
  add column failed_at timestamptz;

alter table private.intake_storage_deletions
  drop constraint intake_storage_deletions_state_check,
  add constraint intake_storage_deletions_state_check
    check(state in ('ready','leased','completed','failed'));

alter table private.intake_storage_deletions
  drop constraint intake_storage_deletions_check,
  add constraint intake_storage_deletions_check check (
    (state='leased' and lease_owner is not null and lease_until is not null and completed_at is null and failed_at is null)
    or (state='ready' and lease_owner is null and lease_until is null and completed_at is null and failed_at is null)
    or (state='completed' and lease_owner is null and lease_until is null and completed_at is not null and failed_at is null)
    or (state='failed' and lease_owner is null and lease_until is null and completed_at is null and failed_at is not null)
  );

create index intake_storage_deletions_failed on private.intake_storage_deletions(failed_at,workspace_id,id)
  where state='failed';

set local role noitra_rpc_owner;
create or replace function private.claim_intake_storage_deletion(p_worker uuid)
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
  join private.attachments a on a.workspace_id=d.workspace_id and a.id=d.attachment_id
  join private.intake_policy_limits l on l.policy_revision=a.intake_policy_revision
  where ((d.state='ready' and d.ready_at<=v_now) or (d.state='leased' and d.lease_until<=v_now))
    and d.attempts<l.storage_deletion_max_attempts
  order by d.ready_at,d.workspace_id,d.id
  limit 1 for update of d skip locked;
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
  and attempts<v_limits.storage_deletion_max_attempts
  and (state='ready' or (state='leased' and lease_until<=v_now)) returning * into v_task;
 if not found then return null; end if;
 return jsonb_build_object('schemaVersion',1,'workspaceId',v_task.workspace_id,'attachmentId',v_task.attachment_id,
  'deletionId',v_task.id,'bucket',v_task.storage_bucket,'objectKey',v_task.object_key,
  'fence',v_task.lease_fence::text,'leaseUntil',v_task.lease_until);
end $$;

create or replace function private.fail_intake_storage_deletion(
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
 if v_task.state='failed' then return jsonb_build_object('schemaVersion',1,'state','terminal_failure','attempts',v_task.attempts); end if;
 v_now:=clock_timestamp();
 if v_task.state<>'leased' or v_task.lease_owner<>p_worker or v_task.lease_fence<>p_fence
  or v_task.lease_until<=v_now then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=v_task.attachment_id;
 if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
 select l.* into v_limits from private.intake_policy_limits l
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 if v_task.attempts>=v_limits.storage_deletion_max_attempts then
  update private.intake_storage_deletions set state='failed',lease_owner=null,lease_until=null,
    failed_at=v_now,last_failure_code=p_failure_code
   where workspace_id=p_workspace and id=p_deletion;
  return jsonb_build_object('schemaVersion',1,'state','terminal_failure','attempts',v_task.attempts);
 end if;
 update private.intake_storage_deletions set state='ready',ready_at=v_now+make_interval(secs=>v_limits.receiving_lease_seconds),
  lease_owner=null,lease_until=null,last_failure_code=p_failure_code
  where workspace_id=p_workspace and id=p_deletion;
 return jsonb_build_object('schemaVersion',1,'state','retry_scheduled','attempts',v_task.attempts);
end $$;

create function private.reap_exhausted_intake_storage_deletions(p_limit integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_now timestamptz:=clock_timestamp();
 v_items jsonb;
begin
 if p_limit is null or p_limit<1 or p_limit>100 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 with candidates as materialized (
  select d.workspace_id,d.id
   from private.intake_storage_deletions d
   join private.attachments a on a.workspace_id=d.workspace_id and a.id=d.attachment_id
   join private.intake_policy_limits l on l.policy_revision=a.intake_policy_revision
   where d.attempts>=l.storage_deletion_max_attempts
    and ((d.state='ready' and d.ready_at<=v_now) or (d.state='leased' and d.lease_until<=v_now))
   order by coalesce(d.lease_until,d.ready_at),d.workspace_id,d.id
   limit p_limit for update of d skip locked
 ), failed as (
  update private.intake_storage_deletions d set state='failed',lease_owner=null,lease_until=null,
   failed_at=v_now,last_failure_code=coalesce(d.last_failure_code,'LEASE_EXHAUSTED')
   from candidates c where d.workspace_id=c.workspace_id and d.id=c.id
   returning d.workspace_id,d.attachment_id,d.id as deletion_id,d.storage_bucket,d.attempts,d.last_failure_code,d.failed_at
 )
 select coalesce(jsonb_agg(jsonb_build_object('workspaceId',workspace_id,'attachmentId',attachment_id,
   'deletionId',deletion_id,'bucket',storage_bucket,'attempts',attempts,'failureCode',last_failure_code,'failedAt',failed_at)
   order by workspace_id,deletion_id),'[]'::jsonb) into v_items from failed;
 return jsonb_build_object('schemaVersion',1,'items',v_items);
end $$;
revoke all on function private.reap_exhausted_intake_storage_deletions(integer) from public,anon,authenticated,noitra_web;
reset role;

alter function private.claim_intake_storage_deletion(uuid) owner to noitra_rpc_owner;
alter function private.fail_intake_storage_deletion(uuid,uuid,uuid,bigint,text) owner to noitra_rpc_owner;
alter function private.reap_exhausted_intake_storage_deletions(integer) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.reap_exhausted_intake_storage_deletions(integer) to noitra_worker;
reset role;

commit;
