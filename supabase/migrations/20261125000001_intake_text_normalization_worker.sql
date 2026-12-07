-- Lease-fenced text/Markdown normalization after a clean malware scan.
-- Derived bytes and source-to-normalized line maps stay in private Storage.
begin;

alter table private.representations
  add column line_map_ref text,
  add column line_map_sha256 text check (line_map_sha256 is null or line_map_sha256 ~ '^[0-9a-f]{64}$'),
  add column line_map_bytes bigint check (line_map_bytes is null or line_map_bytes between 1 and 8388608),
  add constraint representations_line_map_identity_check check (
    (line_map_ref is null and line_map_sha256 is null and line_map_bytes is null)
    or (line_map_ref is not null and line_map_sha256 is not null and line_map_bytes is not null
      and line_map_ref ~ ('^'||workspace_id::text||'/'||attachment_id::text||'/'||version_id::text||'/'||representation_id::text||'\.line-map$'))
  );

grant select, update on private.intake_jobs, private.attachments, private.artifact_versions,
  private.upload_attempts, private.intake_scan_receipts to noitra_rpc_owner;
grant select, insert on private.representations to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.claim_intake_normalization_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.intake_jobs%rowtype;
  v_attachment private.attachments%rowtype;
  v_version private.artifact_versions%rowtype;
  v_scan private.intake_scan_receipts%rowtype;
  v_attempt private.upload_attempts%rowtype;
  v_now timestamptz := clock_timestamp();
  v_lease_until timestamptz;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  -- Stable per-version object references make abandoned uploads discoverable after
  -- the final lease expires. Never delete a key already published as a representation.
  insert into private.intake_storage_deletions(workspace_id, attachment_id, storage_bucket,
    object_key, reason, state)
  select j.workspace_id, j.attachment_id, 'noitra-input-derived',
    j.workspace_id::text || '/' || j.attachment_id::text || '/' || j.version_id::text || '/' || j.version_id::text,
    'orphaned_object', 'ready'
   from private.intake_jobs j where j.kind = 'normalize' and j.state = 'leased'
     and j.lease_until <= v_now and j.attempts >= 2
     and not exists (select 1 from private.representations r
       where r.workspace_id = j.workspace_id and r.attachment_id = j.attachment_id
         and r.version_id = j.version_id and r.representation_id = j.version_id)
  on conflict (storage_bucket, object_key) do nothing;
  insert into private.intake_storage_deletions(workspace_id, attachment_id, storage_bucket,
    object_key, reason, state)
  select j.workspace_id, j.attachment_id, 'noitra-input-derived',
    j.workspace_id::text || '/' || j.attachment_id::text || '/' || j.version_id::text || '/' || j.version_id::text || '.line-map',
    'orphaned_object', 'ready'
   from private.intake_jobs j where j.kind = 'normalize' and j.state = 'leased'
     and j.lease_until <= v_now and j.attempts >= 2
     and not exists (select 1 from private.representations r
       where r.workspace_id = j.workspace_id and r.attachment_id = j.attachment_id
         and r.version_id = j.version_id and r.representation_id = j.version_id)
  on conflict (storage_bucket, object_key) do nothing;

  -- Exhausted expired normalizations stop explicitly and never leave an attachment
  -- appearing to be in progress forever.
  with exhausted as (
    update private.intake_jobs j set state = 'failed', lease_owner = null, lease_until = null,
      completed_at = v_now
     where j.kind = 'normalize' and j.state = 'leased' and j.lease_until <= v_now and j.attempts >= 2
     returning j.workspace_id, j.id, j.attachment_id, j.lease_fence
  ), moved as (
    update private.attachments a set state = 'needs_confirmation'
      from exhausted e where a.workspace_id = e.workspace_id and a.id = e.attachment_id
        and a.state = 'normalizing'
      returning e.workspace_id, e.id, e.attachment_id, e.lease_fence
  )
  insert into private.intake_job_events(workspace_id, job_id, attachment_id, event_type, lease_fence, reason_code)
  select workspace_id, id, attachment_id, 'failed', lease_fence, 'NORMALIZATION_RETRY_EXHAUSTED' from moved;

  select j.* into v_job
    from private.intake_jobs j
    join private.attachments a on a.workspace_id = j.workspace_id and a.id = j.attachment_id
    join private.artifact_versions av on av.workspace_id = j.workspace_id
      and av.attachment_id = j.attachment_id and av.version_id = j.version_id
    join private.upload_attempts u on u.workspace_id = j.workspace_id
      and u.attachment_id = j.attachment_id and u.id = j.upload_attempt_id
      and u.reserved_version_id = j.version_id
    join private.intake_scan_receipts sr on sr.workspace_id = j.workspace_id
      and sr.attachment_id = j.attachment_id and sr.version_id = j.version_id
      and sr.job_id = (select scan.id from private.intake_jobs scan
        where scan.workspace_id = j.workspace_id and scan.attachment_id = j.attachment_id
          and scan.version_id = j.version_id and scan.kind = 'scan' and scan.state = 'completed')
   where j.kind = 'normalize' and (j.state = 'ready' or (j.state = 'leased' and j.lease_until <= v_now))
     and j.attempts < 2 and j.ready_at <= v_now
     and a.state = 'normalizing' and a.access_epoch > 0
     and av.detected_media in ('text/plain', 'text/markdown')
     and a.access_epoch <= 9007199254740991
     and a.declared_format = av.detected_media and av.policy_revision = a.intake_policy_revision
     and u.state = 'committed' and sr.verdict = 'clean'
     and sr.original_sha256 = av.original_sha256 and sr.original_bytes = av.original_bytes
   order by j.ready_at, j.created_at, j.workspace_id, j.id
   for update of j skip locked limit 1;
  if not found then return null; end if;

  select * into v_attachment from private.attachments a
   where a.workspace_id = v_job.workspace_id and a.id = v_job.attachment_id for update;
  select * into v_version from private.artifact_versions av
   where av.workspace_id = v_job.workspace_id and av.attachment_id = v_job.attachment_id
     and av.version_id = v_job.version_id;
  select * into v_attempt from private.upload_attempts u
   where u.workspace_id = v_job.workspace_id and u.attachment_id = v_job.attachment_id
     and u.id = v_job.upload_attempt_id;
  select * into v_scan from private.intake_scan_receipts sr
   where sr.workspace_id = v_job.workspace_id and sr.attachment_id = v_job.attachment_id
     and sr.version_id = v_job.version_id and sr.verdict = 'clean'
   order by sr.completed_at desc, sr.receipt_id desc limit 1;
  if not found or v_attachment.state <> 'normalizing' or v_attempt.state <> 'committed'
     or v_version.detected_media not in ('text/plain', 'text/markdown')
     or v_attachment.declared_format <> v_version.detected_media
     or v_scan.original_sha256 <> v_version.original_sha256
     or v_scan.original_bytes <> v_version.original_bytes then
    raise exception 'INTAKE_NORMALIZATION_SOURCE_INVALID' using errcode = '23514';
  end if;

  v_lease_until := v_now + make_interval(secs => p_lease_seconds);
  update private.intake_jobs j set state = 'leased', lease_owner = p_worker,
    lease_until = v_lease_until, lease_fence = j.lease_fence + 1,
    attempts = j.attempts + 1
   where j.workspace_id = v_job.workspace_id and j.id = v_job.id
   returning * into v_job;
  insert into private.intake_job_events(workspace_id, job_id, attachment_id, event_type, lease_fence)
  values (v_job.workspace_id, v_job.id, v_job.attachment_id, 'claimed', v_job.lease_fence);

  return jsonb_build_object('schemaVersion', 1, 'workspaceId', v_job.workspace_id,
    'attachmentId', v_job.attachment_id, 'jobId', v_job.id,
    'uploadAttemptId', v_job.upload_attempt_id, 'versionId', v_job.version_id,
    'workerId', p_worker, 'leaseFence', v_job.lease_fence::text,
    'leaseUntilUtc', to_char(v_lease_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'sourceObjectKey', v_version.original_ref, 'sourceSha256', v_version.original_sha256,
    'sourceByteLength', v_version.original_bytes, 'declaredMediaType', v_attachment.declared_format,
    'detectedMediaType', v_version.detected_media, 'accessEpoch', v_attachment.access_epoch,
    'intakePolicyRevision', v_attachment.intake_policy_revision,
    'scanReceiptId', v_scan.receipt_id, 'scanReceiptDigest', v_scan.receipt_digest);
end
$$;

create function private.renew_intake_normalization_job(
  p_workspace uuid, p_job uuid, p_worker uuid, p_fence bigint, p_lease_seconds integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_until timestamptz;
begin
  if p_workspace is null or p_job is null or p_worker is null or p_fence is null
     or p_fence < 1 or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  v_until := clock_timestamp() + make_interval(secs => p_lease_seconds);
  update private.intake_jobs j set lease_until = v_until
   where j.workspace_id = p_workspace and j.id = p_job and j.kind = 'normalize'
     and j.state = 'leased' and j.lease_owner = p_worker and j.lease_fence = p_fence
     and j.lease_until > clock_timestamp();
  if not found then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  return jsonb_build_object('schemaVersion', 1, 'jobId', p_job, 'leaseFence', p_fence::text,
    'leaseUntilUtc', to_char(v_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

create function private.complete_intake_normalization_job(
  p_workspace uuid, p_job uuid, p_worker uuid, p_fence bigint,
  p_representation jsonb, p_line_map jsonb, p_canonical_line_map bytea
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.intake_jobs%rowtype;
  v_attachment private.attachments%rowtype;
  v_version private.artifact_versions%rowtype;
  v_scan private.intake_scan_receipts%rowtype;
  v_existing_representation private.representations%rowtype;
  v_now timestamptz := clock_timestamp();
  v_representation_id uuid;
  v_rows integer;
begin
  if p_workspace is null or p_job is null or p_worker is null or p_fence is null or p_fence < 1
     or jsonb_typeof(p_representation) is distinct from 'object'
     or jsonb_typeof(p_line_map) is distinct from 'object' or p_canonical_line_map is null then
    raise exception 'INVALID_INTAKE_NORMALIZATION_RESULT' using errcode = 'P0001';
  end if;
  select * into v_job from private.intake_jobs j
   where j.workspace_id = p_workspace and j.id = p_job for update;
  if found and v_job.kind = 'normalize' and v_job.state = 'completed' then
    if v_job.lease_fence <> p_fence
       or p_representation->>'workerId' is distinct from p_worker::text
       or p_representation->>'leaseFence' is distinct from p_fence::text then
      raise exception 'INTAKE_NORMALIZATION_REPLAY_CONFLICT' using errcode = 'P0001';
    end if;
    select * into v_attachment from private.attachments a
     where a.workspace_id = p_workspace and a.id = v_job.attachment_id;
    if not found then raise exception 'INTAKE_NORMALIZATION_REPLAY_CONFLICT' using errcode = 'P0001'; end if;
    select * into v_existing_representation from private.representations r
     where r.workspace_id = p_workspace and r.attachment_id = v_job.attachment_id
       and r.version_id = v_job.version_id and r.representation_id = (p_representation->>'representationId')::uuid;
    if not found then raise exception 'INTAKE_NORMALIZATION_REPLAY_CONFLICT' using errcode = 'P0001'; end if;
    if v_attachment.state = 'ready' and v_existing_representation.kind = 'text'
       and v_existing_representation.normalizer_revision = 'n4-02-text-1'
       and v_existing_representation.sha256 = p_representation->>'sha256'
       and v_existing_representation.bytes = (p_representation->>'byteLength')::bigint
       and v_existing_representation.internal_ref = p_representation->>'internalRef'
       and v_existing_representation.line_map_ref = p_representation->>'lineMapRef'
       and v_existing_representation.line_map_sha256 = p_representation->>'lineMapSha256'
       and v_existing_representation.line_map_bytes = (p_representation->>'lineMapByteLength')::bigint
       and octet_length(p_canonical_line_map) = v_existing_representation.line_map_bytes
       and encode(extensions.digest(p_canonical_line_map, 'sha256'), 'hex') = v_existing_representation.line_map_sha256
       and convert_from(p_canonical_line_map, 'UTF8')::jsonb = p_line_map then
      return jsonb_build_object('schemaVersion', 1, 'state', 'ready', 'replayed', true,
        'jobId', v_job.id, 'representationId', v_existing_representation.representation_id,
        'representationSha256', v_existing_representation.sha256);
    end if;
    raise exception 'INTAKE_NORMALIZATION_REPLAY_CONFLICT' using errcode = 'P0001';
  end if;
  if not found or v_job.kind <> 'normalize' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.lease_fence <> p_fence
     or v_job.lease_until <= v_now then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_attachment from private.attachments a
   where a.workspace_id = p_workspace and a.id = v_job.attachment_id for update;
  if not found then raise exception 'INTAKE_ATTACHMENT_STATE_CHANGED' using errcode = 'P0001'; end if;
  select * into v_version from private.artifact_versions av
   where av.workspace_id = p_workspace and av.attachment_id = v_job.attachment_id
     and av.version_id = v_job.version_id;
  if not found then raise exception 'INTAKE_NORMALIZATION_SOURCE_INVALID' using errcode = 'P0001'; end if;
  select * into v_scan from private.intake_scan_receipts sr
   where sr.workspace_id = p_workspace and sr.attachment_id = v_job.attachment_id
     and sr.version_id = v_job.version_id and sr.verdict = 'clean'
   order by sr.completed_at desc, sr.receipt_id desc limit 1;
  if not found then raise exception 'INTAKE_NORMALIZATION_SCAN_RECEIPT_INVALID' using errcode = 'P0001'; end if;
  if v_attachment.state <> 'normalizing'
     or p_representation->>'accessEpoch' is distinct from v_attachment.access_epoch::text
     or p_representation->>'sourceSha256' is distinct from v_version.original_sha256
     or p_representation->>'sourceByteLength' is distinct from v_version.original_bytes::text
     or p_representation->>'detectedMediaType' is distinct from v_version.detected_media
     or v_version.detected_media not in ('text/plain', 'text/markdown')
     or v_attachment.declared_format <> v_version.detected_media
     or p_representation->>'schemaVersion' is distinct from '1'
     or p_representation->>'workspaceId' is distinct from p_workspace::text
     or p_representation->>'attachmentId' is distinct from v_job.attachment_id::text
     or p_representation->>'versionId' is distinct from v_job.version_id::text
     or p_representation->>'jobId' is distinct from v_job.id::text
     or p_representation->>'workerId' is distinct from p_worker::text
     or p_representation->>'leaseFence' is distinct from p_fence::text
     or p_representation->>'kind' is distinct from 'text'
     or p_representation->>'normalizerRevision' is distinct from 'n4-02-text-1'
     or coalesce(p_representation->>'sha256', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_representation->>'byteLength', '') !~ '^[1-9][0-9]{0,5}$'
     or (p_representation->>'byteLength')::bigint > 262144
     or p_representation->>'representationId' is distinct from v_job.version_id::text
     or p_representation->>'internalRef' is distinct from
        (p_workspace::text || '/' || v_job.attachment_id::text || '/' || v_job.version_id::text || '/' || p_representation->>'representationId')
     or p_representation->>'lineMapRef' is distinct from
        (p_workspace::text || '/' || v_job.attachment_id::text || '/' || v_job.version_id::text || '/' || p_representation->>'representationId' || '.line-map')
     or coalesce(p_representation->>'lineMapSha256', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_representation->>'lineMapByteLength', '') !~ '^[1-9][0-9]{0,6}$'
     or (p_representation->>'lineMapByteLength')::bigint > 8388608
     or octet_length(convert_to(p_representation::text, 'UTF8')) > 8192
     or octet_length(convert_to(p_line_map::text, 'UTF8')) > 8388608
     or p_line_map->>'schemaVersion' is distinct from '1'
     or p_line_map->>'representationId' is distinct from p_representation->>'representationId'
     or p_line_map->>'sourceSha256' is distinct from p_representation->>'sourceSha256'
     or p_line_map->>'sourceByteLength' is distinct from p_representation->>'sourceByteLength'
     or p_line_map->>'derivedSha256' is distinct from p_representation->>'sha256'
     or p_line_map->>'derivedByteLength' is distinct from p_representation->>'byteLength'
     or p_representation->>'scanReceiptId' is distinct from v_scan.receipt_id::text
     or p_representation->>'scanReceiptDigest' is distinct from v_scan.receipt_digest
     or octet_length(p_canonical_line_map) <> (p_representation->>'lineMapByteLength')::integer
     or encode(extensions.digest(p_canonical_line_map, 'sha256'), 'hex') <> p_representation->>'lineMapSha256'
     or convert_from(p_canonical_line_map, 'UTF8')::jsonb is distinct from p_line_map then
    raise exception 'INTAKE_NORMALIZATION_RESULT_MISMATCH' using errcode = '23514';
  end if;

  v_representation_id := (p_representation->>'representationId')::uuid;
  insert into private.representations(
    workspace_id, attachment_id, version_id, representation_id, kind,
    normalizer_revision, sha256, bytes, internal_ref, provenance,
    line_map_ref, line_map_sha256, line_map_bytes
  ) values (
    p_workspace, v_job.attachment_id, v_job.version_id, v_representation_id, 'text',
    'n4-02-text-1', p_representation->>'sha256', (p_representation->>'byteLength')::bigint,
    p_representation->>'internalRef', jsonb_build_object(
      'schemaVersion', 1, 'sourceSha256', v_version.original_sha256,
      'sourceByteLength', v_version.original_bytes, 'detectedMediaType', v_version.detected_media,
      'scanReceiptId', p_representation->>'scanReceiptId',
      'lineMapAlgorithm', 'n4-02-line-map-v1'),
    p_representation->>'lineMapRef', p_representation->>'lineMapSha256',
    (p_representation->>'lineMapByteLength')::bigint
  ) on conflict (workspace_id, attachment_id, version_id, representation_id) do nothing;
  if not found then
    if not exists (select 1 from private.representations r
      where r.workspace_id = p_workspace and r.attachment_id = v_job.attachment_id
        and r.version_id = v_job.version_id and r.representation_id = v_representation_id
        and r.kind = 'text' and r.normalizer_revision = 'n4-02-text-1'
        and r.sha256 = p_representation->>'sha256'
        and r.bytes = (p_representation->>'byteLength')::bigint
        and r.internal_ref = p_representation->>'internalRef'
        and r.line_map_ref = p_representation->>'lineMapRef'
        and r.line_map_sha256 = p_representation->>'lineMapSha256'
        and r.line_map_bytes = (p_representation->>'lineMapByteLength')::bigint) then
      raise exception 'INTAKE_NORMALIZATION_REPLAY_CONFLICT' using errcode = 'P0001';
    end if;
  end if;

  update private.intake_jobs j set state = 'completed', lease_owner = null,
    lease_until = null, completed_at = v_now
   where j.workspace_id = p_workspace and j.id = p_job and j.state = 'leased'
     and j.lease_owner = p_worker and j.lease_fence = p_fence;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  update private.attachments set state = 'ready'
   where workspace_id = p_workspace and id = v_job.attachment_id and state = 'normalizing'
     and access_epoch::text = p_representation->>'accessEpoch';
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'INTAKE_ATTACHMENT_STATE_CHANGED' using errcode = 'P0001'; end if;
  insert into private.intake_job_events(workspace_id, job_id, attachment_id, event_type, lease_fence)
  values (p_workspace, v_job.id, v_job.attachment_id, 'completed', p_fence);
  return jsonb_build_object('schemaVersion', 1, 'state', 'ready', 'replayed', false,
    'jobId', v_job.id, 'representationId', v_representation_id,
    'representationSha256', p_representation->>'sha256');
end
$$;

create function private.fail_intake_normalization_job(
  p_workspace uuid, p_job uuid, p_worker uuid, p_fence bigint,
  p_failure_code text, p_retryable boolean, p_staged_object_refs text[]
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.intake_jobs%rowtype;
  v_state text;
  v_now timestamptz := clock_timestamp();
begin
  if p_workspace is null or p_job is null or p_worker is null or p_fence is null or p_fence < 1
     or p_failure_code is null or p_failure_code !~ '^[A-Z][A-Z0-9_]{0,79}$'
     or p_retryable is null or p_staged_object_refs is null or cardinality(p_staged_object_refs) > 2 then
    raise exception 'INVALID_INTAKE_NORMALIZATION_FAILURE' using errcode = 'P0001';
  end if;
  select * into v_job from private.intake_jobs j
   where j.workspace_id = p_workspace and j.id = p_job for update;
  if not found or v_job.kind <> 'normalize' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.lease_fence <> p_fence
     or v_job.lease_until <= v_now then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  if exists (select 1 from unnest(p_staged_object_refs) staged(object_ref)
      where staged.object_ref !~ ('^'||p_workspace::text||'/'||v_job.attachment_id::text||'/'
        ||v_job.version_id::text||'/[0-9a-f-]{36}(\.line-map)?$')) then
    raise exception 'INVALID_INTAKE_NORMALIZATION_OBJECT_REF' using errcode = 'P0001';
  end if;
  if p_retryable and v_job.attempts < 2 then
    v_state := 'ready';
    update private.intake_jobs set state = 'ready', ready_at = v_now + interval '5 seconds',
      lease_owner = null, lease_until = null
     where workspace_id = p_workspace and id = p_job;
    insert into private.intake_job_events(workspace_id, job_id, attachment_id, event_type, lease_fence, reason_code)
    values (p_workspace, p_job, v_job.attachment_id, 'retry_scheduled', p_fence, p_failure_code);
  else
    v_state := 'failed';
    update private.intake_jobs set state = 'failed', lease_owner = null,
      lease_until = null, completed_at = v_now
     where workspace_id = p_workspace and id = p_job;
    update private.attachments set state = 'needs_confirmation'
     where workspace_id = p_workspace and id = v_job.attachment_id and state = 'normalizing';
    insert into private.intake_job_events(workspace_id, job_id, attachment_id, event_type, lease_fence, reason_code)
    values (p_workspace, p_job, v_job.attachment_id, 'failed', p_fence, p_failure_code);
  end if;
  insert into private.intake_storage_deletions(workspace_id, attachment_id, storage_bucket,
    object_key, reason, state)
  select p_workspace, v_job.attachment_id, 'noitra-input-derived', staged.object_ref,
    'orphaned_object', 'ready'
   from unnest(p_staged_object_refs) staged(object_ref)
   where v_state = 'failed'
     and not exists (select 1 from private.representations r
     where r.workspace_id = p_workspace and r.attachment_id = v_job.attachment_id
       and r.version_id = v_job.version_id
       and (r.internal_ref = staged.object_ref or r.line_map_ref = staged.object_ref))
  on conflict (storage_bucket, object_key) do nothing;
  return jsonb_build_object('schemaVersion', 1, 'state', v_state, 'jobId', p_job,
    'leaseFence', p_fence::text, 'reasonCode', p_failure_code);
end
$$;

alter function private.claim_intake_normalization_job(uuid, integer) owner to noitra_rpc_owner;
alter function private.renew_intake_normalization_job(uuid, uuid, uuid, bigint, integer) owner to noitra_rpc_owner;
alter function private.complete_intake_normalization_job(uuid, uuid, uuid, bigint, jsonb, jsonb, bytea) owner to noitra_rpc_owner;
alter function private.fail_intake_normalization_job(uuid, uuid, uuid, bigint, text, boolean, text[]) owner to noitra_rpc_owner;
revoke all on function private.claim_intake_normalization_job(uuid, integer) from public, anon, authenticated, noitra_web, noitra_registry_operator;
revoke all on function private.renew_intake_normalization_job(uuid, uuid, uuid, bigint, integer) from public, anon, authenticated, noitra_web, noitra_registry_operator;
revoke all on function private.complete_intake_normalization_job(uuid, uuid, uuid, bigint, jsonb, jsonb, bytea) from public, anon, authenticated, noitra_web, noitra_registry_operator;
revoke all on function private.fail_intake_normalization_job(uuid, uuid, uuid, bigint, text, boolean, text[]) from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.claim_intake_normalization_job(uuid, integer) to noitra_worker;
grant execute on function private.renew_intake_normalization_job(uuid, uuid, uuid, bigint, integer) to noitra_worker;
grant execute on function private.complete_intake_normalization_job(uuid, uuid, uuid, bigint, jsonb, jsonb, bytea) to noitra_worker;
grant execute on function private.fail_intake_normalization_job(uuid, uuid, uuid, bigint, text, boolean, text[]) to noitra_worker;
reset role;
commit;
