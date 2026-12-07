-- Bound observed recovery failures and durably queue unverifiable objects for deletion.
begin;

alter table private.upload_attempts
 add column recovery_failures smallint not null default 0 check(recovery_failures between 0 and 2),
 add column recovery_last_failure_code text check(recovery_last_failure_code is null or recovery_last_failure_code ~ '^[A-Z][A-Z0-9_]{0,79}$');

create table private.intake_recovery_events (
 workspace_id uuid not null,
 event_id uuid not null default gen_random_uuid(),
 attachment_id uuid not null,
 attempt_id uuid not null,
 version_id uuid not null,
 lease_fence bigint not null check(lease_fence > 0),
 failure_number smallint not null check(failure_number between 1 and 2),
 failure_code text not null check(failure_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
 disposition text not null check(disposition in ('retry_scheduled','delete_pending')),
 created_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,event_id),
 unique(workspace_id,attempt_id,lease_fence),
 foreign key(workspace_id,attachment_id,attempt_id,version_id)
  references private.upload_attempts(workspace_id,attachment_id,id,reserved_version_id) on delete restrict
);

alter table private.intake_recovery_events enable row level security;
revoke all on private.intake_recovery_events from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert on private.intake_recovery_events to noitra_rpc_owner;
create trigger intake_recovery_events_append_only before update or delete on private.intake_recovery_events
 for each row execute function private.reject_append_only_change();

create function private.fail_intake_upload_recovery(
 p_actor uuid,p_workspace uuid,p_attachment uuid,p_attempt uuid,p_worker uuid,p_fence bigint,
 p_failure_code text,p_transient boolean
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_attachment private.attachments%rowtype;
 v_attempt private.upload_attempts%rowtype;
 v_reservation private.intake_quota_reservations%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
 v_next_failures smallint;
 v_counter_count integer;
begin
 if p_actor is null or p_workspace is null or p_attachment is null or p_attempt is null
  or p_worker is null or p_fence is null or p_failure_code is null
  or p_failure_code !~ '^[A-Z][A-Z0-9_]{0,79}$' or p_transient is null then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;

 -- Keep the same attachment-before-attempt lock order as the upload commands.
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor for update;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select u.* into v_attempt from private.upload_attempts u
  where u.workspace_id=p_workspace and u.attachment_id=p_attachment and u.id=p_attempt for update;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if v_attempt.state='committed' then
  return jsonb_build_object('schemaVersion',1,'state','committed');
 end if;
 v_now:=clock_timestamp();
 if v_attempt.state<>'prepared' or v_attempt.lease_owner<>p_worker or v_attempt.lease_fence<>p_fence
  or v_attempt.lease_until<=v_now then
  raise exception 'LEASE_LOST' using errcode='P0001';
 end if;

 select l.* into v_limits from private.intake_policy_limits l
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;

 v_next_failures:=v_attempt.recovery_failures+1;
 if p_transient and v_attempt.recovery_failures=0
  and v_attachment.expires_at>v_now+make_interval(secs=>v_limits.receiving_lease_seconds) then
  update private.upload_attempts set recovery_failures=v_next_failures,
   recovery_last_failure_code=p_failure_code,
   lease_until=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at)
  where workspace_id=p_workspace and attachment_id=p_attachment and id=p_attempt;
  insert into private.intake_recovery_events(workspace_id,attachment_id,attempt_id,version_id,lease_fence,
   failure_number,failure_code,disposition)
  values(p_workspace,p_attachment,p_attempt,v_attempt.reserved_version_id,p_fence,v_next_failures,p_failure_code,'retry_scheduled');
  return jsonb_build_object('schemaVersion',1,'state','retry_scheduled','failureNumber',v_next_failures);
 end if;

 select q.* into v_reservation from private.intake_quota_reservations q
  where q.workspace_id=p_workspace and q.attachment_id=p_attachment and q.owner_id=p_actor for update;
 if not found then raise exception 'QUOTA_STATE_INCONSISTENT' using errcode='P0001'; end if;
 if v_reservation.state='held' then
  perform 1 from private.intake_quota_counters c
   where c.workspace_id=p_workspace and ((c.scope_kind='principal' and c.scope_id=p_actor)
    or (c.scope_kind='workspace' and c.scope_id=p_workspace))
   order by c.scope_kind,c.scope_id for update;
  select count(*) into v_counter_count from private.intake_quota_counters c
   where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
    and ((c.scope_kind='principal' and c.scope_id=p_actor)
     or (c.scope_kind='workspace' and c.scope_id=p_workspace));
  if v_counter_count<>2 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;
  update private.intake_quota_counters c set active_uploads=c.active_uploads-1,
   in_flight_bytes=c.in_flight_bytes-v_reservation.expected_bytes,
   reserved_stored_bytes=c.reserved_stored_bytes-v_reservation.expected_bytes,
   revision=c.revision+1,updated_at=v_now
  where c.workspace_id=p_workspace and c.scope_kind='principal' and c.scope_id=p_actor
   and c.limits_revision=v_attachment.intake_policy_revision and c.active_uploads>=1
   and c.in_flight_bytes>=v_reservation.expected_bytes and c.reserved_stored_bytes>=v_reservation.expected_bytes;
  if not found then raise exception 'QUOTA_STATE_INCONSISTENT' using errcode='P0001'; end if;
  update private.intake_quota_counters c set active_uploads=c.active_uploads-1,
   in_flight_bytes=c.in_flight_bytes-v_reservation.expected_bytes,
   reserved_stored_bytes=c.reserved_stored_bytes-v_reservation.expected_bytes,
   revision=c.revision+1,updated_at=v_now
  where c.workspace_id=p_workspace and c.scope_kind='workspace' and c.scope_id=p_workspace
   and c.limits_revision=v_attachment.intake_policy_revision and c.active_uploads>=1
   and c.in_flight_bytes>=v_reservation.expected_bytes and c.reserved_stored_bytes>=v_reservation.expected_bytes;
  if not found then raise exception 'QUOTA_STATE_INCONSISTENT' using errcode='P0001'; end if;
  update private.intake_quota_reservations set state='released',updated_at=v_now
   where workspace_id=p_workspace and attachment_id=p_attachment and state='held';
 elsif v_reservation.state not in ('released','stored') then
  raise exception 'QUOTA_STATE_INCONSISTENT' using errcode='P0001';
 elsif v_reservation.state='stored' then
  raise exception 'QUOTA_STATE_INCONSISTENT' using errcode='P0001';
 end if;

 update private.upload_attempts set state='delete_pending',lease_owner=null,lease_until=null,
  recovery_failures=v_next_failures,recovery_last_failure_code=p_failure_code
 where workspace_id=p_workspace and attachment_id=p_attachment and id=p_attempt;
 if v_attachment.state='receiving' then
  update private.attachments set state='rejected'
   where workspace_id=p_workspace and id=p_attachment and owner_id=p_actor and state='receiving';
 end if;
 insert into private.intake_storage_deletions(workspace_id,attachment_id,storage_bucket,object_key,reason)
  values(p_workspace,p_attachment,'noitra-input-originals',v_attempt.object_key,'failed_upload')
  on conflict(storage_bucket,object_key) do nothing;
 insert into private.intake_recovery_events(workspace_id,attachment_id,attempt_id,version_id,lease_fence,
  failure_number,failure_code,disposition)
 values(p_workspace,p_attachment,p_attempt,v_attempt.reserved_version_id,p_fence,v_next_failures,p_failure_code,'delete_pending');
 return jsonb_build_object('schemaVersion',1,'state','delete_pending','failureNumber',v_next_failures);
end $$;

revoke all on function private.fail_intake_upload_recovery(uuid,uuid,uuid,uuid,uuid,bigint,text,boolean)
 from public,anon,authenticated,noitra_web;
grant execute on function private.fail_intake_upload_recovery(uuid,uuid,uuid,uuid,uuid,bigint,text,boolean) to noitra_worker;
alter function private.fail_intake_upload_recovery(uuid,uuid,uuid,uuid,uuid,bigint,text,boolean) owner to noitra_rpc_owner;

commit;
