-- Register current run-pinned text attachments as grant-scoped context sources.
begin;
set local role noitra_rpc_owner;
create or replace function private.prepare_context_job(
  p_worker uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_lane_id uuid,
  p_job_id uuid,
  p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_job public.assessment_orchestration_jobs%rowtype;
  v_pins public.assessment_pipeline_pins%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
  v_input_payload jsonb;
  v_input_digest text;
  v_policy_revision text;
  v_membership public.memberships%rowtype;
  v_source_digest text;
  v_purposes text[] := array['citation', 'execution', 'planning', 'retrieval', 'verification'];
  v_grant private.context_source_grants%rowtype;
  v_admission_time timestamptz;
  v_attachment_row record;
  v_attachment_json jsonb;
  v_attachment_sources jsonb := '[]'::jsonb;
  v_attachment_count integer := 0;
begin
  if p_worker is null or p_workspace_id is null or p_run_id is null or p_lane_id is null
     or p_job_id is null or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_CONTEXT_JOB' using errcode = 'P0001';
  end if;

  -- Preserve the run-first lock order used by context scope freeze and publication.
  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = p_run_id for share;
  if not found or v_run.status not in ('queued', 'running')
     or v_run.manifest->>'profile' is distinct from 'live' then
    raise exception 'CONTEXT_RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_job from public.assessment_orchestration_jobs j
   where j.workspace_id = p_workspace_id and j.id = p_job_id for share;
  if not found or v_job.run_id <> p_run_id or v_job.lane_id <> p_lane_id
     or v_job.job_kind <> 'context' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  -- Keep the frozen scope digest stable if this job must be reclaimed after a worker crash.
  v_admission_time := v_job.created_at;

  select * into v_lane from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = p_run_id and l.id = p_lane_id for share;
  if not found or v_lane.kind not in ('soul', 'noitra') then
    raise exception 'CONTEXT_LANE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_pins from public.assessment_pipeline_pins p
   where p.workspace_id = p_workspace_id and p.run_id = p_run_id for share;
  if not found or v_run.manifest->>'inputDigest' is distinct from v_pins.input_digest then
    raise exception 'CONTEXT_INPUT_PIN_MISMATCH' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.assessment_preflight_results pf
     where pf.workspace_id = p_workspace_id and pf.run_id = p_run_id
       and pf.is_winner and pf.disposition = 'allowed' and pf.input_digest = v_pins.input_digest
  ) then
    raise exception 'PREFLIGHT_NOT_ALLOWED' using errcode = 'P0001';
  end if;

  select a.* into v_assessment from public.assessment_stage_results a
   where a.workspace_id = p_workspace_id and a.run_id = p_run_id and a.lane_id = p_lane_id
     and a.stage_generation = v_job.stage_generation and a.is_winner
     and a.disposition in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict')
   for share;
  if not found or v_assessment.body_digest !~ '^[0-9a-f]{64}$'
     or v_assessment.body->>'intakeDigest' is distinct from v_pins.input_digest
     or v_assessment.body->>'lane' is distinct from v_lane.kind then
    raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select i.payload, i.digest into v_input_payload, v_input_digest
    from public.input_snapshots i
   where i.workspace_id = p_workspace_id and i.id = v_run.input_id for share;
  if not found or v_input_digest is distinct from v_pins.input_digest
     or jsonb_typeof(v_input_payload) is distinct from 'object'
     or v_input_payload->'taskTextSource'->>'kind' is distinct from 'prompt'
     or jsonb_typeof(v_input_payload->'attachments') is distinct from 'array'
     or jsonb_typeof(v_input_payload->'originalText') is distinct from 'string' then
    raise exception 'UNSUPPORTED_CONTEXT_INPUT' using errcode = 'P0001';
  end if;
  if octet_length(convert_to(v_input_payload->>'originalText', 'UTF8')) not between 1 and 16384
     or length(btrim(v_input_payload->>'originalText')) = 0 then
    raise exception 'UNSUPPORTED_CONTEXT_INPUT' using errcode = 'P0001';
  end if;

  select p.revision into v_policy_revision
    from public.policy_revisions p
    join public.assessment_policy_live_status s on s.policy_revision_id = p.id and s.status = 'active'
   where p.id = v_pins.policy_revision_id and p.state = 'approved'
   for share of s;
  if not found then raise exception 'POLICY_REVOKED' using errcode = 'P0001'; end if;

  select m.* into v_membership
    from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = v_run.user_id and m.state = 'active'
   for share of m, w;
  if not found then raise exception 'MEMBERSHIP_REVOKED' using errcode = 'P0001'; end if;
  if v_membership.epoch > 9007199254740991 then
    raise exception 'CONTEXT_COUNTER_UNSUPPORTED' using errcode = 'P0001';
  end if;

  v_source_digest := encode(extensions.digest(convert_to(v_input_payload->>'originalText', 'UTF8'), 'sha256'), 'hex');
  insert into private.context_sources(workspace_id, source_id, source_kind, owner_id)
  values (p_workspace_id, p_run_id, 'task', v_run.user_id)
  on conflict (workspace_id, source_id) do nothing;
  if not exists (select 1 from private.context_sources s where s.workspace_id = p_workspace_id
      and s.source_id = p_run_id and s.source_kind = 'task' and s.owner_id = v_run.user_id) then
    raise exception 'CONTEXT_SOURCE_IDENTITY_CONFLICT' using errcode = 'P0001';
  end if;

  insert into private.context_source_versions(workspace_id, source_id, source_version_id, source_kind,
      representation_id, representation_digest, source_access_epoch, authority, metadata)
  values (p_workspace_id, p_run_id, p_run_id, 'task', v_run.input_id, v_source_digest, 0,
      'user_supplied', jsonb_build_object('assessmentSourceId', 'prompt.original'))
  on conflict (workspace_id, source_version_id) do nothing;
  if not exists (select 1 from private.context_source_versions s where s.workspace_id = p_workspace_id
      and s.source_id = p_run_id and s.source_version_id = p_run_id and s.source_kind = 'task'
      and s.representation_id = v_run.input_id and s.representation_digest = v_source_digest
      and s.source_access_epoch = 0 and s.authority = 'user_supplied'
      and s.metadata->>'assessmentSourceId' = 'prompt.original') then
    raise exception 'CONTEXT_SOURCE_VERSION_CONFLICT' using errcode = 'P0001';
  end if;

  insert into private.context_task_source_refs(workspace_id, source_version_id, input_id)
  values (p_workspace_id, p_run_id, v_run.input_id)
  on conflict (workspace_id, source_version_id) do nothing;
  if not exists (select 1 from private.context_task_source_refs t where t.workspace_id = p_workspace_id
      and t.source_version_id = p_run_id and t.input_id = v_run.input_id) then
    raise exception 'TASK_SOURCE_REFERENCE_CONFLICT' using errcode = 'P0001';
  end if;

  insert into private.context_source_grants(workspace_id, source_version_id, principal_id,
      allowed_purposes, grant_epoch, active, created_by, updated_by)
  values (p_workspace_id, p_run_id, v_run.user_id, v_purposes, 1, true, v_run.user_id, v_run.user_id)
  on conflict (workspace_id, source_version_id, principal_id) do nothing;
  select g.* into v_grant from private.context_source_grants g
   where g.workspace_id = p_workspace_id and g.source_version_id = p_run_id
     and g.principal_id = v_run.user_id for share;
  if not found or not v_grant.active or v_grant.expires_at is not null
     or cardinality(v_grant.allowed_purposes) <> cardinality(v_purposes)
     or not (v_grant.allowed_purposes @> v_purposes and v_purposes @> v_grant.allowed_purposes) then
    raise exception 'CONTEXT_SOURCE_GRANT_REVOKED' using errcode = 'P0001';
  end if;
  if v_grant.grant_epoch > 9007199254740991 then
    raise exception 'CONTEXT_COUNTER_UNSUPPORTED' using errcode = 'P0001';
  end if;

  for v_attachment_row in
   select rir.position,rir.attachment_id,rir.version_id,rir.access_epoch,
    a.owner_id,a.state as attachment_state,a.access_epoch as current_access_epoch,a.expires_at,
    av.original_sha256,av.original_bytes,av.detected_media,rep.representation_id,rep.sha256,rep.bytes,
    rep.normalizer_revision,rep.internal_ref,rep.line_map_ref,rep.line_map_sha256,rep.line_map_bytes
   from private.run_input_refs rir
   join private.attachments a on a.workspace_id=rir.workspace_id and a.id=rir.attachment_id
   join private.artifact_versions av on av.workspace_id=rir.workspace_id
    and av.attachment_id=rir.attachment_id and av.version_id=rir.version_id
   join private.representations rep on rep.workspace_id=rir.workspace_id
    and rep.attachment_id=rir.attachment_id and rep.version_id=rir.version_id
    and rep.kind='text' and rep.normalizer_revision='n4-02-text-1'
   where rir.workspace_id=p_workspace_id and rir.run_id=p_run_id
    and rir.quote_id=v_run.quote_id and rir.user_id=v_run.user_id
   order by rir.position for share of a
  loop
   if v_attachment_row.owner_id<>v_run.user_id or v_attachment_row.attachment_state<>'ready'
    or v_attachment_row.expires_at<=clock_timestamp()
    or v_attachment_row.current_access_epoch<>v_attachment_row.access_epoch
    or v_attachment_row.access_epoch>9007199254740991
    or v_attachment_row.detected_media not in ('text/plain','text/markdown')
    or v_attachment_row.bytes not between 1 and 262144 then
    raise exception 'CONTEXT_ATTACHMENT_ACCESS_REVOKED' using errcode='P0001';
   end if;
   v_attachment_json:=jsonb_build_object(
    'position',v_attachment_row.position,'handleId',v_attachment_row.attachment_id,
    'versionId',v_attachment_row.version_id,'accessEpoch',v_attachment_row.access_epoch,
    'originalDigestSha256',v_attachment_row.original_sha256,
    'detectedMediaType',v_attachment_row.detected_media,
    'representations',jsonb_build_array(jsonb_build_object(
     'id',v_attachment_row.representation_id,'kind','text','digestSha256',v_attachment_row.sha256,
     'byteLength',v_attachment_row.bytes,'normalizerRevision',v_attachment_row.normalizer_revision,
     'locatorKind','line')));
   if v_input_payload->'attachments'->v_attachment_row.position is distinct from v_attachment_json then
    raise exception 'CONTEXT_ATTACHMENT_SNAPSHOT_MISMATCH' using errcode='P0001';
   end if;

   insert into private.context_sources(workspace_id,source_id,source_kind,owner_id)
    values(p_workspace_id,v_attachment_row.attachment_id,'attachment',v_run.user_id)
    on conflict(workspace_id,source_id) do nothing;
   if not exists(select 1 from private.context_sources s where s.workspace_id=p_workspace_id
     and s.source_id=v_attachment_row.attachment_id and s.source_kind='attachment' and s.owner_id=v_run.user_id) then
    raise exception 'CONTEXT_SOURCE_IDENTITY_CONFLICT' using errcode='P0001';
   end if;
   insert into private.context_source_versions(workspace_id,source_id,source_version_id,source_kind,
    representation_id,representation_digest,source_access_epoch,authority,metadata)
    values(p_workspace_id,v_attachment_row.attachment_id,v_attachment_row.version_id,'attachment',
     v_attachment_row.representation_id,v_attachment_row.sha256,v_attachment_row.access_epoch,
     'user_supplied',jsonb_build_object('intakePolicyRevision',(
       select a.intake_policy_revision from private.attachments a
        where a.workspace_id=p_workspace_id and a.id=v_attachment_row.attachment_id)))
    on conflict(workspace_id,source_version_id) do nothing;
   if not exists(select 1 from private.context_source_versions s where s.workspace_id=p_workspace_id
     and s.source_id=v_attachment_row.attachment_id and s.source_version_id=v_attachment_row.version_id
     and s.source_kind='attachment' and s.representation_id=v_attachment_row.representation_id
     and s.representation_digest=v_attachment_row.sha256 and s.source_access_epoch=v_attachment_row.access_epoch
     and s.authority='user_supplied') then
    raise exception 'CONTEXT_SOURCE_VERSION_CONFLICT' using errcode='P0001';
   end if;
   insert into private.context_attachment_source_refs(workspace_id,source_version_id,attachment_id,
    artifact_version_id,representation_id,representation_digest)
    values(p_workspace_id,v_attachment_row.version_id,v_attachment_row.attachment_id,
     v_attachment_row.version_id,v_attachment_row.representation_id,v_attachment_row.sha256)
    on conflict(workspace_id,source_version_id) do nothing;
   if not exists(select 1 from private.context_attachment_source_refs ar
     where ar.workspace_id=p_workspace_id and ar.source_version_id=v_attachment_row.version_id
      and ar.attachment_id=v_attachment_row.attachment_id and ar.artifact_version_id=v_attachment_row.version_id
      and ar.representation_id=v_attachment_row.representation_id
      and ar.representation_digest=v_attachment_row.sha256) then
    raise exception 'CONTEXT_ATTACHMENT_SOURCE_CONFLICT' using errcode='P0001';
   end if;

   insert into private.context_source_grants(workspace_id,source_version_id,principal_id,
    allowed_purposes,grant_epoch,active,created_by,updated_by)
    values(p_workspace_id,v_attachment_row.version_id,v_run.user_id,v_purposes,1,true,v_run.user_id,v_run.user_id)
    on conflict(workspace_id,source_version_id,principal_id) do nothing;
   select g.* into v_grant from private.context_source_grants g
    where g.workspace_id=p_workspace_id and g.source_version_id=v_attachment_row.version_id
     and g.principal_id=v_run.user_id for share;
   if not found or not v_grant.active or v_grant.expires_at is not null
    or cardinality(v_grant.allowed_purposes)<>cardinality(v_purposes)
    or not (v_grant.allowed_purposes @> v_purposes and v_purposes @> v_grant.allowed_purposes)
    or v_grant.grant_epoch>9007199254740991 then
    raise exception 'CONTEXT_SOURCE_GRANT_REVOKED' using errcode='P0001';
   end if;

   v_attachment_sources:=v_attachment_sources||jsonb_build_array(jsonb_build_object(
    'position',v_attachment_row.position,
    'workspaceId',p_workspace_id,
    'source',jsonb_build_object('sourceId',v_attachment_row.attachment_id,
     'versionId',v_attachment_row.version_id,'kind','attachment',
     'representationId',v_attachment_row.representation_id,
     'representationDigest',v_attachment_row.sha256,'accessEpoch',v_attachment_row.access_epoch,
     'authority','user_supplied'),
    'grantId',v_grant.grant_id,'grantEpoch',v_grant.grant_epoch,
    'bucket','noitra-input-derived','objectRef',v_attachment_row.internal_ref,
    'expectedByteLength',v_attachment_row.bytes,'expectedSha256',v_attachment_row.sha256,
    'originalByteLength',v_attachment_row.original_bytes,'originalSha256',v_attachment_row.original_sha256,
    'lineMapRef',v_attachment_row.line_map_ref,'lineMapByteLength',v_attachment_row.line_map_bytes,
    'lineMapSha256',v_attachment_row.line_map_sha256));
   v_attachment_count:=v_attachment_count+1;
  end loop;
  if v_attachment_count<>jsonb_array_length(v_input_payload->'attachments') then
   raise exception 'CONTEXT_ATTACHMENT_PINS_MISSING' using errcode='P0001';
  end if;
  return jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', p_workspace_id,
    'runId', p_run_id,
    'jobId', p_job_id,
    'laneId', p_lane_id,
    'stageGeneration', v_job.stage_generation::text,
    'fence', v_job.fence::text,
    'inputId', v_run.input_id,
    'inputDigest', v_input_digest,
    'inputBody', v_input_payload,
    'assessment', jsonb_build_object('schemaVersion', 1, 'digest', v_assessment.body_digest, 'body', v_assessment.body),
    'principalId', v_run.user_id,
    'membershipEpoch', v_membership.epoch,
    'mode', v_run.kind,
    'lane', v_lane.kind,
    'policyRevisionId', v_pins.policy_revision_id,
    'policyRevision', v_policy_revision,
    'taxonomyRevisionId', v_pins.taxonomy_revision_id,
    'admissionReferenceTimeUtc', to_char(v_admission_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'attachmentSources',
    v_attachment_sources,
    'source', jsonb_build_object(
      'sourceId', p_run_id,
      'assessmentSourceId', 'prompt.original',
      'versionId', p_run_id,
      'kind', 'task',
      'representationId', v_run.input_id,
      'representationDigest', v_source_digest,
      'accessEpoch', 0,
      'authority', 'user_supplied'
    ),
    'grantId', v_grant.grant_id,
    'grantEpoch', v_grant.grant_epoch
  );
end
$$;
reset role;
commit;
