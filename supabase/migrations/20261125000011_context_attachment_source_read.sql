-- Reauthorize a context attachment read against the active job lease and current grant.
begin;
set local role noitra_rpc_owner;

create function private.read_context_attachment_source(
 p_worker uuid,p_workspace uuid,p_run uuid,p_lane uuid,p_job uuid,p_fence bigint,
 p_version uuid,p_grant uuid,p_grant_epoch bigint
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_run public.runs%rowtype;
 v_job public.assessment_orchestration_jobs%rowtype;
 v_membership public.memberships%rowtype;
 v_attachment private.attachments%rowtype;
 v_ref private.run_input_refs%rowtype;
 v_attachment_ref private.context_attachment_source_refs%rowtype;
 v_source private.context_source_versions%rowtype;
 v_rep private.representations%rowtype;
 v_grant private.context_source_grants%rowtype;
 v_now timestamptz:=clock_timestamp();
begin
 if p_worker is null or p_workspace is null or p_run is null or p_lane is null or p_job is null
  or p_fence is null or p_fence<1 or p_version is null or p_grant is null
  or p_grant_epoch is null or p_grant_epoch<1 then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select r.* into v_run from public.runs r
  where r.workspace_id=p_workspace and r.id=p_run for share;
 if not found or v_run.status not in ('queued','running') then
  raise exception 'CONTEXT_RUN_UNAVAILABLE' using errcode='P0001';
 end if;
 select j.* into v_job from public.assessment_orchestration_jobs j
  where j.workspace_id=p_workspace and j.id=p_job for share;
 if not found or v_job.run_id<>p_run or v_job.lane_id<>p_lane or v_job.job_kind<>'context'
  or v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.fence<>p_fence
  or v_job.lease_until<=v_now then
  raise exception 'LEASE_LOST' using errcode='P0001';
 end if;
 select m.* into v_membership from public.memberships m
  join public.workspaces w on w.id=m.workspace_id and w.state='active'
  where m.workspace_id=p_workspace and m.user_id=v_run.user_id and m.state='active'
  for share of m,w;
 if not found then raise exception 'MEMBERSHIP_REVOKED' using errcode='P0001'; end if;

 select rir.* into v_ref from private.run_input_refs rir
  where rir.workspace_id=p_workspace and rir.run_id=p_run and rir.version_id=p_version
   and rir.user_id=v_run.user_id;
 if not found then raise exception 'CONTEXT_ATTACHMENT_NOT_ADMITTED' using errcode='P0001'; end if;
 select a.* into v_attachment from private.attachments a
  where a.workspace_id=p_workspace and a.id=v_ref.attachment_id and a.owner_id=v_run.user_id for share;
 if not found or v_attachment.state<>'ready' or v_attachment.expires_at<=v_now
  or v_attachment.access_epoch<>v_ref.access_epoch then
  raise exception 'CONTEXT_ATTACHMENT_ACCESS_REVOKED' using errcode='P0001';
 end if;
 select ar.* into v_attachment_ref from private.context_attachment_source_refs ar
  where ar.workspace_id=p_workspace and ar.source_version_id=p_version
   and ar.attachment_id=v_ref.attachment_id and ar.artifact_version_id=v_ref.version_id;
 if not found then raise exception 'CONTEXT_ATTACHMENT_SOURCE_UNAVAILABLE' using errcode='P0001'; end if;
 select s.* into v_source from private.context_source_versions s
  where s.workspace_id=p_workspace and s.source_version_id=p_version
   and s.source_id=v_ref.attachment_id and s.source_kind='attachment'
   and s.representation_id=v_attachment_ref.representation_id
   and s.representation_digest=v_attachment_ref.representation_digest
   and s.source_access_epoch=v_ref.access_epoch;
 if not found then raise exception 'CONTEXT_ATTACHMENT_SOURCE_UNAVAILABLE' using errcode='P0001'; end if;
 select r.* into v_rep from private.representations r
  where r.workspace_id=p_workspace and r.attachment_id=v_ref.attachment_id
   and r.version_id=v_ref.version_id and r.representation_id=v_attachment_ref.representation_id
   and r.sha256=v_attachment_ref.representation_digest and r.kind='text'
   and r.normalizer_revision='n4-02-text-1';
 if not found or v_rep.line_map_ref is null or v_rep.line_map_sha256 is null or v_rep.line_map_bytes is null then
  raise exception 'CONTEXT_ATTACHMENT_REPRESENTATION_UNAVAILABLE' using errcode='P0001';
 end if;
 select g.* into v_grant from private.context_source_grants g
  where g.workspace_id=p_workspace and g.source_version_id=p_version
   and g.principal_id=v_run.user_id and g.grant_id=p_grant for share;
 if not found or not v_grant.active or v_grant.expires_at is not null
  or v_grant.grant_epoch<>p_grant_epoch or v_grant.grant_epoch=9223372036854775807
  or not ('retrieval'=any(v_grant.allowed_purposes)) then
  raise exception 'CONTEXT_SOURCE_GRANT_REVOKED' using errcode='P0001';
 end if;
 return jsonb_build_object('schemaVersion',1,'workspaceId',p_workspace,'runId',p_run,
  'laneId',p_lane,'jobId',p_job,'workerId',p_worker,'fence',p_fence::text,
  'attachmentId',v_ref.attachment_id,'versionId',p_version,
  'representationId',v_rep.representation_id,'bucket','noitra-input-derived',
  'objectRef',v_rep.internal_ref,'expectedByteLength',v_rep.bytes,'expectedSha256',v_rep.sha256,
  'lineMapRef',v_rep.line_map_ref,'lineMapByteLength',v_rep.line_map_bytes,
  'lineMapSha256',v_rep.line_map_sha256,'accessEpoch',v_attachment.access_epoch,
  'grantId',v_grant.grant_id,'grantEpoch',v_grant.grant_epoch);
end $$;

alter function private.read_context_attachment_source(uuid,uuid,uuid,uuid,uuid,bigint,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.read_context_attachment_source(uuid,uuid,uuid,uuid,uuid,bigint,uuid,uuid,bigint)
 from public,anon,authenticated,noitra_web;
grant execute on function private.read_context_attachment_source(uuid,uuid,uuid,uuid,uuid,bigint,uuid,uuid,bigint)
 to noitra_worker;
reset role;
commit;
