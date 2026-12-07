-- Fenced malware-scan job processing and immutable scan receipts.
-- This migration must follow the complete 0001-0033 chain and has not been
-- runtime-qualified. Only a trusted worker may claim or complete scan jobs.
begin;

create table private.intake_scan_receipts (
  workspace_id uuid not null,
  receipt_id uuid not null default gen_random_uuid(),
  attachment_id uuid not null,
  job_id uuid not null,
  upload_attempt_id uuid not null,
  version_id uuid not null,
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  original_sha256 text not null check (original_sha256 ~ '^[0-9a-f]{64}$'),
  original_bytes bigint not null check (original_bytes between 1 and 8388608),
  detected_media_type text not null check (detected_media_type in (
    'text/plain','text/markdown','application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png','image/jpeg','audio/wav','audio/webm','audio/mp4'
  )),
  scanner_family text not null check (scanner_family='clamav_instream'),
  scanner_version text not null check (length(scanner_version) between 1 and 64 and scanner_version !~ '[[:cntrl:][:space:]/]'),
  signature_database_version bigint not null check (signature_database_version > 0),
  signature_database_updated_at timestamptz not null,
  verdict text not null check (verdict in ('clean','infected')),
  started_at timestamptz not null,
  completed_at timestamptz not null,
  policy_revision text not null check (length(policy_revision) between 1 and 128),
  receipt_digest text not null check (receipt_digest ~ '^[0-9a-f]{64}$'),
  receipt_body jsonb not null check (jsonb_typeof(receipt_body)='object' and octet_length(convert_to(receipt_body::text,'UTF8'))<=8192),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,receipt_id),
  unique (workspace_id,job_id),
  unique (workspace_id,attachment_id,version_id,receipt_id),
  foreign key (workspace_id,job_id) references private.intake_jobs(workspace_id,id) on delete restrict,
  foreign key (workspace_id,attachment_id,upload_attempt_id,version_id)
    references private.upload_attempts(workspace_id,attachment_id,id,reserved_version_id) on delete restrict,
  foreign key (workspace_id,attachment_id) references private.attachments(workspace_id,id) on delete restrict,
  check (completed_at >= started_at and signature_database_updated_at <= completed_at
    and completed_at-signature_database_updated_at <= interval '24 hours'),
  check (receipt_body->>'schemaVersion'='1'
    and receipt_body->>'workspaceId'=workspace_id::text
    and receipt_body->>'attachmentId'=attachment_id::text
    and receipt_body->>'jobId'=job_id::text
    and receipt_body->>'uploadAttemptId'=upload_attempt_id::text
    and receipt_body->>'versionId'=version_id::text
    and receipt_body->>'workerId'=worker_id::text
    and receipt_body->>'leaseFence'=lease_fence::text
    and receipt_body->>'originalSha256'=original_sha256
    and receipt_body->>'originalByteLength'=original_bytes::text
    and receipt_body->>'detectedMediaType'=detected_media_type
    and receipt_body->>'scannerFamily'=scanner_family
    and receipt_body->>'scannerVersion'=scanner_version
    and receipt_body->>'signatureDatabaseVersion'=signature_database_version::text
    and receipt_body->>'signatureDatabaseUpdatedAtUtc'=to_char(signature_database_updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    and receipt_body->>'verdict'=verdict
    and receipt_body->>'startedAtUtc'=to_char(started_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    and receipt_body->>'completedAtUtc'=to_char(completed_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    and receipt_body->>'policyRevision'=policy_revision)
);
create index intake_scan_receipts_by_attachment
  on private.intake_scan_receipts(workspace_id,attachment_id,version_id,completed_at desc);

alter table private.artifact_versions
  add constraint artifact_versions_scan_receipt_fk
  foreign key (workspace_id,attachment_id,version_id,scan_receipt_ref)
  references private.intake_scan_receipts(workspace_id,attachment_id,version_id,receipt_id)
  on delete restrict;

create function private.reject_intake_scan_receipt_change()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode='P0001';
end
$$;
create trigger intake_scan_receipts_append_only before update or delete on private.intake_scan_receipts
  for each row execute function private.reject_intake_scan_receipt_change();
revoke all on function private.reject_intake_scan_receipt_change() from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.reject_intake_scan_receipt_change() owner to noitra_rpc_owner;

create function private.reject_scanned_intake_attachment(
  p_workspace uuid,p_attachment uuid,p_upload_attempt uuid
) returns void language plpgsql security definer set search_path='' as $$
declare
  v_attachment private.attachments%rowtype;
  v_attempt private.upload_attempts%rowtype;
  v_reservation private.intake_quota_reservations%rowtype;
  v_counter_count integer;
  v_rows integer;
begin
  select a.* into v_attachment from private.attachments a
   where a.workspace_id=p_workspace and a.id=p_attachment for update;
  if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
  select u.* into v_attempt from private.upload_attempts u
   where u.workspace_id=p_workspace and u.attachment_id=p_attachment and u.id=p_upload_attempt for update;
  if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;

  if v_attachment.state<>'rejected' then
    update private.attachments set state='rejected',access_epoch=access_epoch+1
     where workspace_id=p_workspace and id=p_attachment;
  end if;

  if v_attempt.state='committed' then
    update private.upload_attempts set state='delete_pending',committed_by=null
     where workspace_id=p_workspace and attachment_id=p_attachment and id=p_upload_attempt;
    insert into private.intake_storage_deletions(
      workspace_id,attachment_id,storage_bucket,object_key,reason,state
    ) values (p_workspace,p_attachment,'noitra-input-originals',v_attempt.object_key,'failed_upload','ready')
    on conflict (storage_bucket,object_key) do nothing;
  elsif v_attempt.state not in ('delete_pending','deleted') then
    raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001';
  end if;

  select q.* into v_reservation from private.intake_quota_reservations q
   where q.workspace_id=p_workspace and q.attachment_id=p_attachment for update;
  if not found then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;
  if v_reservation.state='stored' then
    perform 1 from private.intake_quota_counters c
     where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
       and ((c.scope_kind='principal' and c.scope_id=v_attachment.owner_id)
         or (c.scope_kind='workspace' and c.scope_id=p_workspace))
     order by c.scope_kind,c.scope_id for update;
    select count(*) into v_counter_count from private.intake_quota_counters c
     where c.workspace_id=p_workspace and c.limits_revision=v_attachment.intake_policy_revision
       and ((c.scope_kind='principal' and c.scope_id=v_attachment.owner_id)
         or (c.scope_kind='workspace' and c.scope_id=p_workspace));
    if v_counter_count<>2 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;

    update private.intake_quota_counters set stored_bytes=stored_bytes-v_reservation.expected_bytes,
      revision=revision+1,updated_at=clock_timestamp()
     where workspace_id=p_workspace and limits_revision=v_attachment.intake_policy_revision
       and scope_kind='principal' and scope_id=v_attachment.owner_id
       and stored_bytes>=v_reservation.expected_bytes;
    get diagnostics v_rows=row_count;
    if v_rows<>1 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;

    update private.intake_quota_counters set stored_bytes=stored_bytes-v_reservation.expected_bytes,
      revision=revision+1,updated_at=clock_timestamp()
     where workspace_id=p_workspace and limits_revision=v_attachment.intake_policy_revision
       and scope_kind='workspace' and scope_id=p_workspace
       and stored_bytes>=v_reservation.expected_bytes;
    get diagnostics v_rows=row_count;
    if v_rows<>1 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;

    update private.intake_quota_reservations set state='released',updated_at=clock_timestamp()
     where workspace_id=p_workspace and attachment_id=p_attachment and state='stored';
  elsif v_reservation.state<>'released' then
    raise exception 'INTAKE_QUOTA_STATE_INCONSISTENT' using errcode='P0001';
  end if;
end
$$;
revoke all on function private.reject_scanned_intake_attachment(uuid,uuid,uuid) from public,anon,authenticated,noitra_web,noitra_worker;
grant execute on function private.reject_scanned_intake_attachment(uuid,uuid,uuid) to noitra_rpc_owner;
alter function private.reject_scanned_intake_attachment(uuid,uuid,uuid) owner to noitra_rpc_owner;

create function private.claim_intake_scan_job(p_worker uuid,p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_job private.intake_jobs%rowtype;
  v_attachment private.attachments%rowtype;
  v_attempt private.upload_attempts%rowtype;
  v_limits private.intake_policy_limits%rowtype;
  v_now timestamptz:=clock_timestamp();
  v_lease_until timestamptz;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;
  -- A worker may crash on its last permitted lease. Reap that expired claim
  -- before selecting another job so the attachment is rejected and storage
  -- cleanup is durably queued instead of leaving it scanning forever.
  select j.* into v_job from private.intake_jobs j
   where j.kind='scan' and j.state='leased' and j.attempts>=2 and j.lease_until<=v_now
   order by j.lease_until,j.created_at,j.workspace_id,j.id
   limit 1 for update skip locked;
  if found then
    update private.intake_jobs set state='failed',lease_owner=null,lease_until=null,completed_at=v_now
     where workspace_id=v_job.workspace_id and id=v_job.id;
    insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence,reason_code)
     values(v_job.workspace_id,v_job.id,v_job.attachment_id,'failed',v_job.lease_fence,'SCAN_LEASE_EXHAUSTED');
    perform private.reject_scanned_intake_attachment(v_job.workspace_id,v_job.attachment_id,v_job.upload_attempt_id);
    return null;
  end if;
  select j.* into v_job from private.intake_jobs j
   join private.attachments a on a.workspace_id=j.workspace_id and a.id=j.attachment_id
   join private.upload_attempts u on u.workspace_id=j.workspace_id and u.attachment_id=j.attachment_id
     and u.id=j.upload_attempt_id and u.reserved_version_id=j.version_id
   where j.kind='scan' and j.attempts<2
     and (j.state='ready' and j.ready_at<=v_now or j.state='leased' and j.lease_until<=v_now)
     and a.expires_at>v_now and a.state in ('stored','scanning') and u.state='committed'
   order by j.ready_at,j.created_at,j.workspace_id,j.id
   limit 1 for update of j skip locked;
  if not found then return null; end if;

  select a.* into v_attachment from private.attachments a
   where a.workspace_id=v_job.workspace_id and a.id=v_job.attachment_id;
  select u.* into v_attempt from private.upload_attempts u
   where u.workspace_id=v_job.workspace_id and u.attachment_id=v_job.attachment_id and u.id=v_job.upload_attempt_id;
  select l.* into v_limits from private.intake_policy_limits l
   where l.policy_revision=v_attachment.intake_policy_revision;
  if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
  v_lease_until:=least(v_now+make_interval(secs=>least(p_lease_seconds,v_limits.receiving_lease_seconds)),v_attachment.expires_at);
  if v_lease_until<=v_now then raise exception 'ATTACHMENT_NOT_READY' using errcode='P0001'; end if;

  update private.intake_jobs set state='leased',lease_owner=p_worker,lease_fence=lease_fence+1,
    lease_until=v_lease_until,attempts=attempts+1
   where workspace_id=v_job.workspace_id and id=v_job.id
   returning * into v_job;
  update private.attachments set state='scanning'
   where workspace_id=v_job.workspace_id and id=v_job.attachment_id and state in ('stored','scanning');
  insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence)
   values(v_job.workspace_id,v_job.id,v_job.attachment_id,'claimed',v_job.lease_fence);

  return jsonb_build_object('schemaVersion',1,'workspaceId',v_job.workspace_id,'attachmentId',v_job.attachment_id,
    'jobId',v_job.id,'uploadAttemptId',v_attempt.id,'versionId',v_job.version_id,'workerId',p_worker,
    'leaseFence',v_job.lease_fence::text,'objectKey',v_attempt.object_key,'expectedSha256',v_attempt.measured_sha256,
    'expectedByteLength',v_attempt.measured_bytes,'declaredMediaType',v_attachment.declared_format,
    'intakePolicyRevision',v_attachment.intake_policy_revision,'leaseUntilUtc',v_lease_until);
end
$$;

create function private.renew_intake_scan_job(p_workspace uuid,p_job uuid,p_worker uuid,p_fence bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_job private.intake_jobs%rowtype;
  v_attachment private.attachments%rowtype;
  v_limits private.intake_policy_limits%rowtype;
  v_now timestamptz:=clock_timestamp();
  v_lease_until timestamptz;
begin
  if p_workspace is null or p_job is null or p_worker is null or p_fence is null then
    raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;
  select j.* into v_job from private.intake_jobs j
   where j.workspace_id=p_workspace and j.id=p_job for update;
  if not found or v_job.kind<>'scan' or v_job.state<>'leased' or v_job.lease_owner<>p_worker
     or v_job.lease_fence<>p_fence or v_job.lease_until<=v_now then
    raise exception 'LEASE_LOST' using errcode='P0001';
  end if;
  select a.* into v_attachment from private.attachments a
   where a.workspace_id=p_workspace and a.id=v_job.attachment_id;
  if not found or v_attachment.state<>'scanning' or v_attachment.expires_at<=v_now then
    raise exception 'LEASE_LOST' using errcode='P0001';
  end if;
  select l.* into v_limits from private.intake_policy_limits l
   where l.policy_revision=v_attachment.intake_policy_revision;
  if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
  v_lease_until:=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at);
  update private.intake_jobs set lease_until=v_lease_until
   where workspace_id=p_workspace and id=p_job;
  return jsonb_build_object('schemaVersion',1,'leaseUntilUtc',v_lease_until,'leaseFence',p_fence::text);
end
$$;

create function private.record_intake_scan_result(
  p_workspace uuid,p_job uuid,p_worker uuid,p_fence bigint,p_receipt jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_job private.intake_jobs%rowtype;
  v_attachment private.attachments%rowtype;
  v_attempt private.upload_attempts%rowtype;
  v_receipt_body jsonb;
  v_receipt_id uuid;
  v_receipt_digest text;
  v_verdict text;
  v_detected_media text;
  v_existing private.intake_scan_receipts%rowtype;
  v_now timestamptz:=clock_timestamp();
  v_reason text;
begin
  if p_workspace is null or p_job is null or p_worker is null or p_fence is null
     or jsonb_typeof(p_receipt) is distinct from 'object'
     or (select count(*) from jsonb_object_keys(p_receipt))<>3
     or p_receipt->>'schemaVersion' is distinct from '1'
     or p_receipt->>'digest' !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_receipt->'body') is distinct from 'object'
     or (select count(*) from jsonb_object_keys(p_receipt->'body'))<>19 then
    raise exception 'INVALID_SCAN_RECEIPT' using errcode='P0001';
  end if;
  v_receipt_body:=p_receipt->'body';
  v_receipt_digest:=p_receipt->>'digest';
  v_verdict:=v_receipt_body->>'verdict';
  v_detected_media:=v_receipt_body->>'detectedMediaType';
  if v_verdict not in ('clean','infected') or v_detected_media not in (
      'text/plain','text/markdown','application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/png','image/jpeg','audio/wav','audio/webm','audio/mp4')
     or v_receipt_body->>'scannerFamily' is distinct from 'clamav_instream'
     or v_receipt_body->>'scannerVersion' is null
     or v_receipt_body->>'scannerVersion' ~ '[[:cntrl:][:space:]/]'
     or coalesce((v_receipt_body->>'signatureDatabaseVersion')::bigint,0)<=0
     or coalesce(v_receipt_body->>'leaseFence','')<>p_fence::text
     or v_receipt_body->>'workspaceId' is distinct from p_workspace::text
     or v_receipt_body->>'jobId' is distinct from p_job::text
     or v_receipt_body->>'workerId' is distinct from p_worker::text then
    raise exception 'INVALID_SCAN_RECEIPT' using errcode='P0001';
  end if;

  select j.* into v_job from private.intake_jobs j
   where j.workspace_id=p_workspace and j.id=p_job for update;
  if not found or v_job.kind<>'scan' then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_job.state='completed' or v_job.state='failed' then
    select r.* into v_existing from private.intake_scan_receipts r
     where r.workspace_id=p_workspace and r.job_id=p_job;
    if found and v_existing.receipt_digest=v_receipt_digest then
      return jsonb_build_object('schemaVersion',1,'state',v_job.state,'verdict',v_existing.verdict,'receiptId',v_existing.receipt_id);
    end if;
    raise exception 'SCAN_RESULT_CONFLICT' using errcode='P0001';
  end if;
  if v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.lease_fence<>p_fence or v_job.lease_until<=v_now then
    raise exception 'LEASE_LOST' using errcode='P0001';
  end if;
  select a.* into v_attachment from private.attachments a
   where a.workspace_id=p_workspace and a.id=v_job.attachment_id for update;
  select u.* into v_attempt from private.upload_attempts u
   where u.workspace_id=p_workspace and u.attachment_id=v_job.attachment_id and u.id=v_job.upload_attempt_id for update;
  if not found or v_attempt.state<>'committed' or v_attempt.reserved_version_id<>v_job.version_id
     or v_receipt_body->>'attachmentId' is distinct from v_job.attachment_id::text
     or v_receipt_body->>'uploadAttemptId' is distinct from v_job.upload_attempt_id::text
     or v_receipt_body->>'versionId' is distinct from v_job.version_id::text
     or v_receipt_body->>'originalSha256' is distinct from v_attempt.measured_sha256
     or (v_receipt_body->>'originalByteLength')::bigint is distinct from v_attempt.measured_bytes
     or v_receipt_body->>'policyRevision' is distinct from v_attachment.intake_policy_revision then
    raise exception 'SCAN_SOURCE_MISMATCH' using errcode='P0001';
  end if;
  if v_receipt_body->>'completedAtUtc' is null or v_receipt_body->>'startedAtUtc' is null
     or (v_receipt_body->>'completedAtUtc')::timestamptz<(v_receipt_body->>'startedAtUtc')::timestamptz
     or (v_receipt_body->>'completedAtUtc')::timestamptz>v_now+interval '5 minutes'
     or (v_receipt_body->>'signatureDatabaseUpdatedAtUtc')::timestamptz>(v_receipt_body->>'completedAtUtc')::timestamptz
     or (v_receipt_body->>'completedAtUtc')::timestamptz-(v_receipt_body->>'signatureDatabaseUpdatedAtUtc')::timestamptz>interval '24 hours' then
    raise exception 'SCAN_METADATA_INVALID' using errcode='P0001';
  end if;

  insert into private.intake_scan_receipts(
    workspace_id,attachment_id,job_id,upload_attempt_id,version_id,worker_id,lease_fence,
    original_sha256,original_bytes,detected_media_type,scanner_family,scanner_version,
    signature_database_version,signature_database_updated_at,verdict,started_at,completed_at,
    policy_revision,receipt_digest,receipt_body
  ) values (
    p_workspace,v_job.attachment_id,p_job,v_job.upload_attempt_id,v_job.version_id,p_worker,p_fence,
    v_attempt.measured_sha256,v_attempt.measured_bytes,v_detected_media,'clamav_instream',
    v_receipt_body->>'scannerVersion',(v_receipt_body->>'signatureDatabaseVersion')::bigint,
    (v_receipt_body->>'signatureDatabaseUpdatedAtUtc')::timestamptz,v_verdict,
    (v_receipt_body->>'startedAtUtc')::timestamptz,(v_receipt_body->>'completedAtUtc')::timestamptz,
    v_attachment.intake_policy_revision,v_receipt_digest,v_receipt_body
  ) returning receipt_id into v_receipt_id;

  if v_verdict='infected' then
    update private.intake_jobs set state='failed',lease_owner=null,lease_until=null,completed_at=v_now
     where workspace_id=p_workspace and id=p_job;
    insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence,reason_code)
     values(p_workspace,p_job,v_job.attachment_id,'failed',p_fence,'SCAN_REJECTED');
    perform private.reject_scanned_intake_attachment(p_workspace,v_job.attachment_id,v_job.upload_attempt_id);
    return jsonb_build_object('schemaVersion',1,'state','rejected','verdict','infected','receiptId',v_receipt_id);
  end if;

  insert into private.artifact_versions(
    workspace_id,attachment_id,version_id,original_attempt_id,original_ref,original_sha256,original_bytes,
    detected_media,scan_receipt_ref,policy_revision
  ) values (
    p_workspace,v_job.attachment_id,v_job.version_id,v_job.upload_attempt_id,v_attempt.object_key,
    v_attempt.measured_sha256,v_attempt.measured_bytes,v_detected_media,v_receipt_id,v_attachment.intake_policy_revision
  );

  if v_detected_media in ('text/plain','text/markdown') and v_attachment.declared_format=v_detected_media then
    insert into private.intake_jobs(workspace_id,attachment_id,upload_attempt_id,version_id,kind,state)
     values(p_workspace,v_job.attachment_id,v_job.upload_attempt_id,v_job.version_id,'normalize','ready');
    update private.attachments set state='normalizing'
     where workspace_id=p_workspace and id=v_job.attachment_id;
  else
    v_reason:=case when v_attachment.declared_format<>v_detected_media then 'FILE_FORMAT_MISMATCH' else 'PARSER_UNAVAILABLE' end;
    update private.attachments set state='needs_confirmation'
     where workspace_id=p_workspace and id=v_job.attachment_id;
  end if;

  update private.intake_jobs set state='completed',lease_owner=null,lease_until=null,completed_at=v_now
   where workspace_id=p_workspace and id=p_job;
  insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence,reason_code)
   values(p_workspace,p_job,v_job.attachment_id,'completed',p_fence,v_reason);
  return jsonb_build_object('schemaVersion',1,'state',case when v_reason is null then 'normalizing' else 'needs_confirmation' end,
    'verdict','clean','receiptId',v_receipt_id,'reasonCode',v_reason);
end
$$;

create function private.fail_intake_scan_job(
  p_workspace uuid,p_job uuid,p_worker uuid,p_fence bigint,p_failure_code text,p_retryable boolean
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_job private.intake_jobs%rowtype;
  v_attachment private.attachments%rowtype;
  v_limits private.intake_policy_limits%rowtype;
  v_now timestamptz:=clock_timestamp();
begin
  if p_workspace is null or p_job is null or p_worker is null or p_fence is null
     or p_failure_code is null or p_failure_code !~ '^[A-Z][A-Z0-9_]{0,79}$' or p_retryable is null then
    raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;
  select j.* into v_job from private.intake_jobs j
   where j.workspace_id=p_workspace and j.id=p_job for update;
  if not found or v_job.kind<>'scan' then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_job.state='failed' then return jsonb_build_object('schemaVersion',1,'state','failed','attempts',v_job.attempts); end if;
  if v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.lease_fence<>p_fence or v_job.lease_until<=v_now then
    raise exception 'LEASE_LOST' using errcode='P0001';
  end if;
  select a.* into v_attachment from private.attachments a
   where a.workspace_id=p_workspace and a.id=v_job.attachment_id for update;
  if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
  select l.* into v_limits from private.intake_policy_limits l
   where l.policy_revision=v_attachment.intake_policy_revision;
  if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;

  if p_retryable and v_job.attempts<2 then
    update private.intake_jobs set state='ready',ready_at=v_now+make_interval(secs=>v_limits.receiving_lease_seconds),
      lease_owner=null,lease_until=null
     where workspace_id=p_workspace and id=p_job;
    insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence,reason_code)
     values(p_workspace,p_job,v_job.attachment_id,'retry_scheduled',p_fence,p_failure_code);
    return jsonb_build_object('schemaVersion',1,'state','retry_scheduled','attempts',v_job.attempts);
  end if;

  update private.intake_jobs set state='failed',lease_owner=null,lease_until=null,completed_at=v_now
   where workspace_id=p_workspace and id=p_job;
  insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence,reason_code)
   values(p_workspace,p_job,v_job.attachment_id,'failed',p_fence,p_failure_code);
  perform private.reject_scanned_intake_attachment(p_workspace,v_job.attachment_id,v_job.upload_attempt_id);
  return jsonb_build_object('schemaVersion',1,'state','failed','attempts',v_job.attempts,'reasonCode',p_failure_code);
end
$$;

alter table private.intake_scan_receipts enable row level security;
revoke all on private.intake_scan_receipts from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert on private.intake_scan_receipts to noitra_rpc_owner;
grant select,update on private.intake_jobs to noitra_rpc_owner;
grant select,update on private.attachments,private.upload_attempts to noitra_rpc_owner;
grant select,insert,update on private.intake_quota_reservations,private.intake_quota_counters to noitra_rpc_owner;
grant select,insert,update on private.intake_storage_deletions to noitra_rpc_owner;
grant select,insert on private.artifact_versions to noitra_rpc_owner;
revoke all on function private.claim_intake_scan_job(uuid,integer) from public,anon,authenticated,noitra_web;
revoke all on function private.renew_intake_scan_job(uuid,uuid,uuid,bigint) from public,anon,authenticated,noitra_web;
revoke all on function private.record_intake_scan_result(uuid,uuid,uuid,bigint,jsonb) from public,anon,authenticated,noitra_web;
revoke all on function private.fail_intake_scan_job(uuid,uuid,uuid,bigint,text,boolean) from public,anon,authenticated,noitra_web;
grant execute on function private.claim_intake_scan_job(uuid,integer) to noitra_worker;
grant execute on function private.renew_intake_scan_job(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.record_intake_scan_result(uuid,uuid,uuid,bigint,jsonb) to noitra_worker;
grant execute on function private.fail_intake_scan_job(uuid,uuid,uuid,bigint,text,boolean) to noitra_worker;

alter function private.claim_intake_scan_job(uuid,integer) owner to noitra_rpc_owner;
alter function private.renew_intake_scan_job(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.record_intake_scan_result(uuid,uuid,uuid,bigint,jsonb) owner to noitra_rpc_owner;
alter function private.fail_intake_scan_job(uuid,uuid,uuid,bigint,text,boolean) owner to noitra_rpc_owner;

commit;
