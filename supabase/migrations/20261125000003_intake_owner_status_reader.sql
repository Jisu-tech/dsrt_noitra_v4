-- Owner-scoped, content-free attachment status projection for the N4-02 UI.
begin;
set local role noitra_rpc_owner;

create function private.get_intake_attachment_status(p_actor uuid,p_workspace uuid,p_attachment uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_attachment private.attachments%rowtype;
  v_representation private.representations%rowtype;
  v_failure text;
begin
  if p_actor is null or p_workspace is null or p_attachment is null then
    raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;
  select a.* into v_attachment
    from private.attachments a
    join public.workspaces w on w.id=a.workspace_id and w.state='active'
    join public.memberships m on m.workspace_id=a.workspace_id and m.user_id=p_actor and m.state='active'
   where a.workspace_id=p_workspace and a.id=p_attachment and a.owner_id=p_actor;
  if not found then return null; end if;

  if v_attachment.state='ready' then
    select r.* into v_representation
      from private.representations r
     where r.workspace_id=p_workspace and r.attachment_id=p_attachment and r.kind='text'
     order by r.created_at desc,r.representation_id desc limit 1;
    if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
  end if;

  if v_attachment.state in ('rejected','needs_confirmation') then
    select case
      when e.reason_code='SCAN_REJECTED' then 'SCAN_REJECTED'
      when e.reason_code='INTAKE_NORMALIZATION_INVALID_UTF8' then 'NORMALIZATION_UTF8_INVALID'
      when e.reason_code='INTAKE_NORMALIZATION_NUL_BYTE' then 'NORMALIZATION_NUL_BYTE'
      when e.reason_code='INTAKE_NORMALIZATION_DERIVED_TEXT_EMPTY' then 'NORMALIZATION_DERIVED_EMPTY'
      when e.reason_code='INTAKE_NORMALIZATION_DERIVED_TEXT_TOO_LARGE' then 'NORMALIZATION_DERIVED_TOO_LARGE'
      when e.reason_code in ('INTAKE_NORMALIZATION_INPUT_INVALID','INTAKE_NORMALIZATION_ORIGINAL_TOO_LARGE',
        'INTAKE_NORMALIZATION_SOURCE_KEY_INVALID','INTAKE_NORMALIZATION_SOURCE_INTEGRITY_INVALID')
        then 'NORMALIZATION_SOURCE_INVALID'
      else 'INTAKE_PROCESSING_FAILED'
    end into v_failure
      from private.intake_job_events e
      join private.intake_jobs j on j.workspace_id=e.workspace_id and j.id=e.job_id
     where e.workspace_id=p_workspace and e.attachment_id=p_attachment and e.event_type='failed'
     order by e.created_at desc,e.event_id desc limit 1;
    if v_attachment.state='rejected' then v_failure:=coalesce(v_failure,'INTAKE_PROCESSING_FAILED'); end if;
  end if;

  return jsonb_build_object(
    'schemaVersion',1,'attachmentId',v_attachment.id,'state',v_attachment.state,'accessEpoch',v_attachment.access_epoch::text,
    'declaredByteLength',v_attachment.declared_bytes,'expiresAt',v_attachment.expires_at,
    'failureCode',v_failure,
    'representation',case when v_attachment.state='ready' then jsonb_build_object(
      'versionId',v_representation.version_id,'representationId',v_representation.representation_id,
      'kind',v_representation.kind,'digestSha256',v_representation.sha256,'byteLength',v_representation.bytes,
      'normalizerRevision',v_representation.normalizer_revision) else null end
  );
end
$$;

revoke all on function private.get_intake_attachment_status(uuid,uuid,uuid) from public,anon,authenticated,noitra_worker;
grant execute on function private.get_intake_attachment_status(uuid,uuid,uuid) to noitra_web;

reset role;
commit;
