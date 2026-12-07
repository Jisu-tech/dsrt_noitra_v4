-- Fenced upload reservation and commit commands. Storage I/O runs outside these SQL transactions.

create function private.begin_intake_upload(
 p_actor uuid,p_workspace uuid,p_attachment uuid,p_idempotency_key text,p_upload_owner uuid,p_request_bytes bigint
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_role text;
 v_attachment private.attachments%rowtype;
 v_attempt private.upload_attempts%rowtype;
 v_reservation private.intake_quota_reservations%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_key_digest text;
 v_now timestamptz;
 v_attempt_id uuid;
 v_object_key text;
 v_lease_until timestamptz;
 v_reservation_held boolean;
begin
 if p_actor is null or p_workspace is null or p_attachment is null or p_upload_owner is null
  or p_request_bytes is null or p_request_bytes not between 1 and 8388608
  or p_idempotency_key is null or octet_length(p_idempotency_key) not between 8 and 180
  or p_idempotency_key ~ '[[:cntrl:]]' then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select m.role into v_role from public.memberships m join public.workspaces w
  on w.id=m.workspace_id and w.state='active'
  where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share of m,w;
 if v_role is null or v_role='viewer' then raise exception 'NOT_FOUND' using errcode='P0001'; end if;

 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor for update;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if p_request_bytes<>v_attachment.declared_bytes then raise exception 'UPLOAD_LENGTH_MISMATCH' using errcode='P0001'; end if;
 v_now:=clock_timestamp();
 if v_attachment.state in ('revoked','purged','rejected','expired') then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if v_attachment.expires_at<=v_now and v_attachment.state in ('created','receiving') then
  raise exception 'ATTACHMENT_NOT_READY' using errcode='P0001';
 end if;
 select l.* into v_limits from private.intake_policy_limits l
  join public.policy_revisions p on p.revision=l.policy_revision and p.state='approved'
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 select q.* into v_reservation from private.intake_quota_reservations q
  where q.workspace_id=p_workspace and q.attachment_id=p_attachment and q.owner_id=p_actor for update;
 v_reservation_held:=found and v_reservation.state='held';

 v_key_digest:=encode(extensions.digest(convert_to(p_idempotency_key,'UTF8'),'sha256'),'hex');
 select u.* into v_attempt from private.upload_attempts u
  where u.workspace_id=p_workspace and u.attachment_id=p_attachment and u.idempotency_digest=v_key_digest for update;
 if found then
  if v_attempt.attachment_access_epoch<>v_attachment.access_epoch then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_attempt.state='committed' then
   return jsonb_build_object('schemaVersion',1,'mode','verify_replay','attemptId',v_attempt.id,
    'versionId',v_attempt.reserved_version_id,'expectedBytes',v_attempt.expected_bytes,
    'expectedSha256',v_attempt.measured_sha256,'fence',v_attempt.lease_fence::text);
  end if;
  if v_attempt.state='receiving' and v_attempt.lease_until<=v_now
   and v_attempt.attachment_access_epoch=v_attachment.access_epoch then
   v_lease_until:=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at);
   update private.upload_attempts set lease_owner=p_upload_owner,lease_fence=lease_fence+1,lease_until=v_lease_until
    where workspace_id=p_workspace and attachment_id=p_attachment and id=v_attempt.id returning * into v_attempt;
   return jsonb_build_object('schemaVersion',1,'mode','write','attemptId',v_attempt.id,'versionId',v_attempt.reserved_version_id,
    'objectKey',v_attempt.object_key,'expectedBytes',v_attempt.expected_bytes,'fence',v_attempt.lease_fence::text,'leaseUntil',v_attempt.lease_until);
  end if;
  if v_attempt.state='prepared' and v_attempt.lease_until<=v_now then
   v_lease_until:=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at);
   update private.upload_attempts set lease_owner=p_upload_owner,lease_fence=lease_fence+1,lease_until=v_lease_until
    where workspace_id=p_workspace and attachment_id=p_attachment and id=v_attempt.id returning * into v_attempt;
   return jsonb_build_object('schemaVersion',1,'mode','recover','attemptId',v_attempt.id,'versionId',v_attempt.reserved_version_id,
    'objectKey',v_attempt.object_key,'expectedBytes',v_attempt.expected_bytes,'expectedSha256',v_attempt.measured_sha256,
    'fence',v_attempt.lease_fence::text,'leaseUntil',v_attempt.lease_until);
  end if;
  if v_attempt.state in ('receiving','prepared') then raise exception 'UPLOAD_IN_PROGRESS' using errcode='P0001'; end if;
  raise exception 'IDEMPOTENCY_CONFLICT' using errcode='P0001';
 end if;

 if v_attachment.state not in ('created','receiving') then raise exception 'UPLOAD_ALREADY_COMMITTED' using errcode='P0001'; end if;
 if not v_reservation_held then raise exception 'ATTACHMENT_NOT_READY' using errcode='P0001'; end if;
 select u.* into v_attempt from private.upload_attempts u
  where u.workspace_id=p_workspace and u.attachment_id=p_attachment
   and u.state in ('receiving','prepared')
  order by u.created_at desc,u.id desc limit 1 for update;
 if found then
  if v_attempt.state='prepared' or v_attempt.lease_until>v_now then raise exception 'UPLOAD_IN_PROGRESS' using errcode='P0001'; end if;
  update private.upload_attempts set state='failed',lease_owner=null,lease_until=null
   where workspace_id=p_workspace and attachment_id=p_attachment and id=v_attempt.id;
  insert into private.intake_storage_deletions(workspace_id,attachment_id,storage_bucket,object_key,reason)
   values(p_workspace,p_attachment,'noitra-input-originals',v_attempt.object_key,'failed_upload') on conflict(storage_bucket,object_key) do nothing;
 end if;

 v_attempt_id:=gen_random_uuid();
 v_object_key:=p_workspace::text||'/'||p_attachment::text||'/'||v_attempt_id::text;
 v_lease_until:=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at);
 insert into private.upload_attempts(workspace_id,attachment_id,id,attachment_access_epoch,idempotency_digest,object_key,
  expected_bytes,state,lease_owner,lease_fence,lease_until)
 values(p_workspace,p_attachment,v_attempt_id,v_attachment.access_epoch,v_key_digest,v_object_key,
  v_attachment.declared_bytes,'receiving',p_upload_owner,1,v_lease_until)
 returning * into v_attempt;
 update private.attachments set state='receiving'
  where workspace_id=p_workspace and id=p_attachment and owner_id=p_actor;
 return jsonb_build_object('schemaVersion',1,'mode','write','attemptId',v_attempt.id,'versionId',v_attempt.reserved_version_id,
  'objectKey',v_attempt.object_key,'expectedBytes',v_attempt.expected_bytes,'fence',v_attempt.lease_fence::text,'leaseUntil',v_attempt.lease_until);
end $$;

create function private.renew_intake_upload(
 p_actor uuid,p_workspace uuid,p_attachment uuid,p_attempt uuid,p_upload_owner uuid,p_fence bigint
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_role text;
 v_attempt private.upload_attempts%rowtype;
 v_attachment private.attachments%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
 v_lease_until timestamptz;
begin
 if p_actor is null or p_workspace is null or p_attachment is null or p_attempt is null or p_upload_owner is null or p_fence is null then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select m.role into v_role from public.memberships m join public.workspaces w
  on w.id=m.workspace_id and w.state='active'
  where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share of m,w;
 if v_role is null or v_role='viewer' then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor for update;
 if not found or v_attachment.state in ('revoked','purged','rejected','expired') then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select u.* into v_attempt from private.upload_attempts u
  where u.workspace_id=p_workspace and u.attachment_id=p_attachment and u.id=p_attempt for update;
 v_now:=clock_timestamp();
 if not found or v_attempt.state not in ('receiving','prepared') or v_attempt.lease_owner<>p_upload_owner
  or v_attempt.lease_fence<>p_fence or v_attempt.lease_until<=v_now
  or v_attempt.attachment_access_epoch<>v_attachment.access_epoch or v_attachment.expires_at<=v_now
  or v_attachment.state<>'receiving' then
  raise exception 'LEASE_LOST' using errcode='P0001';
 end if;
 select l.* into v_limits from private.intake_policy_limits l
  join public.policy_revisions p on p.revision=l.policy_revision and p.state='approved'
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 v_lease_until:=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at);
 update private.upload_attempts set lease_until=v_lease_until
  where workspace_id=p_workspace and attachment_id=p_attachment and id=p_attempt;
 return jsonb_build_object('schemaVersion',1,'leaseUntil',v_lease_until,'fence',p_fence::text);
end $$;

create function private.prepare_intake_upload(
 p_actor uuid,p_workspace uuid,p_attachment uuid,p_attempt uuid,p_upload_owner uuid,p_fence bigint,
 p_measured_bytes bigint,p_measured_sha256 text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_role text;
 v_attempt private.upload_attempts%rowtype;
 v_attachment private.attachments%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
 v_lease_until timestamptz;
begin
 if p_actor is null or p_workspace is null or p_attachment is null or p_attempt is null or p_upload_owner is null
  or p_fence is null or p_measured_bytes is null or p_measured_sha256 is null or p_measured_sha256 !~ '^[0-9a-f]{64}$' then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select m.role into v_role from public.memberships m join public.workspaces w
  on w.id=m.workspace_id and w.state='active'
  where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share of m,w;
 if v_role is null or v_role='viewer' then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor for update;
 v_now:=clock_timestamp();
 if not found or v_attachment.state<>'receiving' or v_attachment.expires_at<=v_now then
  raise exception 'ATTACHMENT_NOT_READY' using errcode='P0001';
 end if;
 select u.* into v_attempt from private.upload_attempts u
  where u.workspace_id=p_workspace and u.attachment_id=p_attachment and u.id=p_attempt for update;
 v_now:=clock_timestamp();
 if not found or v_attempt.lease_owner<>p_upload_owner or v_attempt.lease_fence<>p_fence
  or v_attempt.lease_until<=v_now or v_attempt.attachment_access_epoch<>v_attachment.access_epoch
  or v_attachment.expires_at<=v_now then
  raise exception 'LEASE_LOST' using errcode='P0001';
 end if;
 if p_measured_bytes<>v_attempt.expected_bytes then raise exception 'UPLOAD_LENGTH_MISMATCH' using errcode='P0001'; end if;
 select l.* into v_limits from private.intake_policy_limits l
  join public.policy_revisions p on p.revision=l.policy_revision and p.state='approved'
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 if v_attempt.state='prepared' then
  if v_attempt.measured_sha256<>p_measured_sha256 or v_attempt.measured_bytes<>p_measured_bytes then
   raise exception 'IDEMPOTENCY_CONFLICT' using errcode='P0001';
  end if;
  return jsonb_build_object('schemaVersion',1,'state','prepared','attemptId',p_attempt,'objectKey',v_attempt.object_key,
   'expectedBytes',v_attempt.expected_bytes,'sha256',v_attempt.measured_sha256,'fence',p_fence::text,'leaseUntil',v_attempt.lease_until);
 end if;
 if v_attempt.state<>'receiving' then raise exception 'ATTACHMENT_NOT_READY' using errcode='P0001'; end if;
 v_lease_until:=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at);
 update private.upload_attempts set measured_bytes=p_measured_bytes,measured_sha256=p_measured_sha256,
  state='prepared',lease_until=v_lease_until
  where workspace_id=p_workspace and attachment_id=p_attachment and id=p_attempt;
 return jsonb_build_object('schemaVersion',1,'state','prepared','attemptId',p_attempt,'objectKey',v_attempt.object_key,
  'expectedBytes',p_measured_bytes,'sha256',p_measured_sha256,'fence',p_fence::text,'leaseUntil',v_lease_until);
end $$;

create function private.commit_intake_upload(
 p_actor uuid,p_workspace uuid,p_attachment uuid,p_attempt uuid,p_upload_owner uuid,p_fence bigint,
 p_verified_bytes bigint,p_verified_sha256 text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_role text;
 v_attachment private.attachments%rowtype;
 v_attempt private.upload_attempts%rowtype;
 v_reservation private.intake_quota_reservations%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
 v_counter_count integer;
begin
 if p_actor is null or p_workspace is null or p_attachment is null or p_attempt is null or p_upload_owner is null or p_fence is null
  or p_verified_bytes is null or p_verified_sha256 is null or p_verified_sha256 !~ '^[0-9a-f]{64}$' then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select m.role into v_role from public.memberships m join public.workspaces w
  on w.id=m.workspace_id and w.state='active'
  where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share of m,w;
 if v_role is null or v_role='viewer' then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor for update;
 if not found or v_attachment.state in ('revoked','purged','rejected','expired') then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select u.* into v_attempt from private.upload_attempts u
  where u.workspace_id=p_workspace and u.attachment_id=p_attachment and u.id=p_attempt for update;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 v_now:=clock_timestamp();
 if v_attempt.state='committed' then
  if v_attempt.committed_by=p_upload_owner and v_attempt.lease_fence=p_fence
   and v_attempt.attachment_access_epoch=v_attachment.access_epoch
   and v_attempt.measured_bytes=p_verified_bytes and v_attempt.measured_sha256=p_verified_sha256 then
   return jsonb_build_object('schemaVersion',1,'state','stored','attemptId',p_attempt,'versionId',v_attempt.reserved_version_id);
  end if;
  raise exception 'LEASE_LOST' using errcode='P0001';
 end if;
 if v_attachment.expires_at<=v_now or v_attempt.state<>'prepared' or v_attempt.lease_owner<>p_upload_owner or v_attempt.lease_fence<>p_fence
  or v_attempt.lease_until<=v_now or v_attempt.attachment_access_epoch<>v_attachment.access_epoch
  or v_attachment.state<>'receiving' then
  raise exception 'LEASE_LOST' using errcode='P0001';
 end if;
 if v_attempt.measured_bytes<>p_verified_bytes or v_attempt.measured_sha256<>p_verified_sha256 then
  raise exception 'PAYLOAD_INTEGRITY_INVALID' using errcode='P0001';
 end if;
 select l.* into v_limits from private.intake_policy_limits l
  join public.policy_revisions p on p.revision=l.policy_revision and p.state='approved'
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 select q.* into v_reservation from private.intake_quota_reservations q
  where q.workspace_id=p_workspace and q.attachment_id=p_attachment and q.owner_id=v_attachment.owner_id for update;
 if not found or v_reservation.state<>'held' or v_reservation.expected_bytes<>p_verified_bytes then
  raise exception 'QUOTA_STATE_INCONSISTENT' using errcode='P0001';
 end if;
 perform 1 from private.intake_quota_counters c
  where c.workspace_id=p_workspace and ((c.scope_kind='principal' and c.scope_id=v_attachment.owner_id)
   or (c.scope_kind='workspace' and c.scope_id=p_workspace))
  order by c.scope_kind,c.scope_id for update;
 select count(*) into v_counter_count from private.intake_quota_counters c
  where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
   and ((c.scope_kind='principal' and c.scope_id=v_attachment.owner_id)
    or (c.scope_kind='workspace' and c.scope_id=p_workspace));
 if v_counter_count<>2 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;
 update private.intake_quota_counters c set active_uploads=c.active_uploads-1,
  in_flight_bytes=c.in_flight_bytes-v_reservation.expected_bytes,
  reserved_stored_bytes=c.reserved_stored_bytes-v_reservation.expected_bytes,stored_bytes=c.stored_bytes+p_verified_bytes,
  revision=c.revision+1,updated_at=v_now
  where c.workspace_id=p_workspace and c.scope_kind='principal' and c.scope_id=v_attachment.owner_id
   and c.limits_revision=v_attachment.intake_policy_revision and c.active_uploads>=1
   and c.in_flight_bytes>=v_reservation.expected_bytes and c.reserved_stored_bytes>=v_reservation.expected_bytes
   and c.stored_bytes+p_verified_bytes<=c.max_stored_bytes;
 if not found then raise exception 'QUOTA_EXCEEDED' using errcode='P0001'; end if;
 update private.intake_quota_counters c set active_uploads=c.active_uploads-1,
  in_flight_bytes=c.in_flight_bytes-v_reservation.expected_bytes,
  reserved_stored_bytes=c.reserved_stored_bytes-v_reservation.expected_bytes,stored_bytes=c.stored_bytes+p_verified_bytes,
  revision=c.revision+1,updated_at=v_now
  where c.workspace_id=p_workspace and c.scope_kind='workspace' and c.scope_id=p_workspace
   and c.limits_revision=v_attachment.intake_policy_revision and c.active_uploads>=1
   and c.in_flight_bytes>=v_reservation.expected_bytes and c.reserved_stored_bytes>=v_reservation.expected_bytes
   and c.stored_bytes+p_verified_bytes<=c.max_stored_bytes;
 if not found then raise exception 'QUOTA_EXCEEDED' using errcode='P0001'; end if;
 update private.intake_quota_reservations set state='stored',updated_at=v_now
  where workspace_id=p_workspace and attachment_id=p_attachment and state='held';
 update private.upload_attempts set state='committed',lease_owner=null,committed_by=p_upload_owner,lease_until=null,completed_at=v_now
  where workspace_id=p_workspace and attachment_id=p_attachment and id=p_attempt;
 update private.attachments set state='stored'
  where workspace_id=p_workspace and id=p_attachment;
 insert into private.intake_jobs(workspace_id,attachment_id,upload_attempt_id,version_id,kind,state)
  values(p_workspace,p_attachment,p_attempt,v_attempt.reserved_version_id,'scan','ready');
 return jsonb_build_object('schemaVersion',1,'state','stored','attemptId',p_attempt,'versionId',v_attempt.reserved_version_id);
end $$;

revoke all on function private.begin_intake_upload(uuid,uuid,uuid,text,uuid,bigint) from public,anon,authenticated,noitra_web;
revoke all on function private.renew_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint) from public,anon,authenticated,noitra_web;
revoke all on function private.prepare_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) from public,anon,authenticated,noitra_web;
revoke all on function private.commit_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) from public,anon,authenticated,noitra_web;

grant execute on function private.begin_intake_upload(uuid,uuid,uuid,text,uuid,bigint) to noitra_worker;
grant execute on function private.renew_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.prepare_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) to noitra_worker;
grant execute on function private.commit_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) to noitra_worker;

alter function private.begin_intake_upload(uuid,uuid,uuid,text,uuid,bigint) owner to noitra_rpc_owner;
alter function private.renew_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.prepare_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) owner to noitra_rpc_owner;
alter function private.commit_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) owner to noitra_rpc_owner;
