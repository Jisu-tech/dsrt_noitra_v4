-- Permit task indexing for attachment-bearing inputs and publish each derived
-- attachment representation under its own lease- and grant-fenced revision.
begin;
set local role noitra_rpc_owner;

do $migration$
declare
  v_function text;
  v_old text := $old$
  if jsonb_array_length(v_input->'attachments') <> 0 then
    raise exception 'UNSUPPORTED_CONTEXT_INPUT' using errcode = 'P0001';
  end if;
$old$;
begin
  select pg_get_functiondef('private.publish_context_index(uuid,uuid,uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure)
    into v_function;
  if position(v_old in v_function) = 0
     or length(v_function) - length(replace(v_function, v_old, '')) <> length(v_old) then
    raise exception 'CONTEXT_INDEX_ATTACHMENT_GUARD_SHAPE_UNEXPECTED';
  end if;
  execute replace(v_function, v_old, '');
end
$migration$;

create function private.publish_context_attachment_index(
  p_worker uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_lane_id uuid,
  p_job_id uuid,
  p_fence bigint,
  p_position integer,
  p_source_claim jsonb,
  p_source_text text,
  p_chunks jsonb,
  p_canonical_chunks bytea,
  p_build_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_preparation jsonb;
  v_current_claim jsonb;
  v_access jsonb;
  v_run public.runs%rowtype;
  v_job public.assessment_orchestration_jobs%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
  v_source private.context_source_versions%rowtype;
  v_input_bytes bytea;
  v_revision text;
  v_index private.context_index_revisions%rowtype;
  v_chunk jsonb;
  v_objectives text[];
  v_expected_required text[];
  v_chunk_digest text;
  v_storage_id uuid;
  v_start bigint;
  v_end bigint;
  v_byte_length integer;
  v_text text;
  v_excerpt_bytes bytea;
  v_count integer;
  v_inserted integer := 0;
  v_grant private.context_source_grants%rowtype;
begin
  if p_worker is null or p_workspace_id is null or p_run_id is null or p_lane_id is null
     or p_job_id is null or p_fence is null or p_fence < 1 or p_position not between 0 and 3
     or p_source_claim is null or jsonb_typeof(p_source_claim) is distinct from 'object'
     or p_source_text is null or p_chunks is null or jsonb_typeof(p_chunks) is distinct from 'array' then
    raise exception 'CONTEXT_ATTACHMENT_INDEX_REQUEST_INVALID' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_chunks) not between 1 and 512
     or p_canonical_chunks is null or octet_length(p_canonical_chunks) not between 1 and 524288
     or p_build_digest is null or p_build_digest !~ '^[0-9a-f]{64}$'
     or convert_from(p_canonical_chunks, 'UTF8')::jsonb is distinct from p_chunks
     or encode(extensions.digest(p_canonical_chunks, 'sha256'), 'hex') is distinct from p_build_digest then
    raise exception 'CONTEXT_ATTACHMENT_INDEX_DIGEST_INVALID' using errcode = 'P0001';
  end if;

  select private.prepare_context_job(p_worker,p_workspace_id,p_run_id,p_lane_id,p_job_id,p_fence)
    into v_preparation;
  if v_preparation is null or v_preparation->>'runId' is distinct from p_run_id::text
     or v_preparation->>'laneId' is distinct from p_lane_id::text
     or v_preparation->>'jobId' is distinct from p_job_id::text then
    raise exception 'CONTEXT_PREPARATION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_current_claim := v_preparation->'attachmentSources'->p_position;
  if v_current_claim is null or v_current_claim is distinct from p_source_claim
     or v_current_claim->>'position' is distinct from p_position::text then
    raise exception 'CONTEXT_ATTACHMENT_CLAIM_STALE' using errcode = 'P0001';
  end if;

  v_input_bytes := convert_to(p_source_text, 'UTF8');
  if octet_length(v_input_bytes) not between 1 and 262144
     or octet_length(v_input_bytes) <> (v_current_claim->>'expectedByteLength')::integer
     or encode(extensions.digest(v_input_bytes, 'sha256'), 'hex') is distinct from v_current_claim->>'expectedSha256' then
    raise exception 'CONTEXT_ATTACHMENT_TEXT_INTEGRITY_INVALID' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = p_run_id for share;
  if not found or v_run.status not in ('queued','running') or v_run.manifest->>'profile' is distinct from 'live' then
    raise exception 'CONTEXT_RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_job from public.assessment_orchestration_jobs j
   where j.workspace_id = p_workspace_id and j.id = p_job_id for share;
  if not found or v_job.run_id <> p_run_id or v_job.lane_id <> p_lane_id
     or v_job.job_kind <> 'context' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select a.* into v_assessment from public.assessment_stage_results a
   where a.workspace_id = p_workspace_id and a.run_id = p_run_id and a.lane_id = p_lane_id
     and a.stage_generation = v_job.stage_generation and a.is_winner
     and a.disposition in ('proceed','proceed_with_assumption','partial','restrict') for share;
  if not found or v_assessment.body_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select array_agg(value order by value) into v_objectives
    from jsonb_array_elements_text(v_assessment.body->'decision'->'allowedIds') ids(value);
  if v_objectives is null or cardinality(v_objectives) not between 1 and 8 then
    raise exception 'ASSESSMENT_OBJECTIVE_SCOPE_INVALID' using errcode = 'P0001';
  end if;

  select s.* into v_source from private.context_source_versions s
   where s.workspace_id = p_workspace_id
     and s.source_id = (v_current_claim->'source'->>'sourceId')::uuid
     and s.source_version_id = (v_current_claim->'source'->>'versionId')::uuid
     and s.source_kind = 'attachment'
     and s.representation_id = (v_current_claim->'source'->>'representationId')::uuid
     and s.representation_digest = v_current_claim->'source'->>'representationDigest'
     and s.source_access_epoch = (v_current_claim->'source'->>'accessEpoch')::bigint
     and s.authority = 'user_supplied' for share;
  if not found then raise exception 'CONTEXT_ATTACHMENT_SOURCE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select private.read_context_attachment_source(p_worker,p_workspace_id,p_run_id,p_lane_id,p_job_id,p_fence,
      (v_current_claim->'source'->>'versionId')::uuid,(v_current_claim->>'grantId')::uuid,
      (v_current_claim->>'grantEpoch')::bigint)
    into v_access;
  if v_access->>'versionId' is distinct from v_current_claim->'source'->>'versionId'
     or v_access->>'representationId' is distinct from v_current_claim->'source'->>'representationId'
     or v_access->>'bucket' is distinct from v_current_claim->>'bucket'
     or v_access->>'objectRef' is distinct from v_current_claim->>'objectRef'
     or v_access->>'expectedSha256' is distinct from v_current_claim->>'expectedSha256'
     or v_access->>'expectedByteLength' is distinct from v_current_claim->>'expectedByteLength'
     or v_access->>'accessEpoch' is distinct from v_current_claim->'source'->>'accessEpoch'
     or v_access->>'grantId' is distinct from v_current_claim->>'grantId'
     or v_access->>'grantEpoch' is distinct from v_current_claim->>'grantEpoch' then
    raise exception 'CONTEXT_ATTACHMENT_ACCESS_REVOKED' using errcode = 'P0001';
  end if;
  select g.* into v_grant from private.context_source_grants g
   where g.workspace_id = p_workspace_id and g.source_version_id = v_source.source_version_id
     and g.principal_id = v_run.user_id and g.grant_id = (v_current_claim->>'grantId')::uuid
     and g.grant_epoch = (v_current_claim->>'grantEpoch')::bigint and g.active
     and g.expires_at is null and 'retrieval' = any(g.allowed_purposes) for share;
  if not found then raise exception 'CONTEXT_SOURCE_GRANT_REVOKED' using errcode = 'P0001'; end if;

  v_revision := 'text-chunker-2048-v2:' || p_run_id::text || ':' || p_position::text;
  v_count := jsonb_array_length(p_chunks);
  select * into v_index from private.context_index_revisions r
   where r.workspace_id = p_workspace_id and r.revision = v_revision for update;
  if found then
    if v_index.state = 'complete' and v_index.expected_chunk_count = v_count
       and v_index.actual_chunk_count = v_count and v_index.build_digest = p_build_digest
       and (select count(*) from private.context_chunks c where c.workspace_id = p_workspace_id
         and c.source_version_id = v_source.source_version_id and c.index_revision_id = v_index.index_revision_id) = v_count then
      return jsonb_build_object('schemaVersion',1,'indexRevisionId',v_index.index_revision_id,
        'buildDigest',p_build_digest,'chunkCount',v_count,'reused',true);
    end if;
    raise exception 'CONTEXT_INDEX_REVISION_CONFLICT' using errcode = 'P0001';
  end if;
  insert into private.context_index_revisions(workspace_id,revision,tokenizer_revision,normalizer_revision,
      engine_profile,state,expected_chunk_count,created_by)
  values(p_workspace_id,v_revision,'unicode-nfkc-lower-tokenizer-v1','unicode-nfkc-lower-v1',
      'text-chunker-2048-v2','building',v_count,v_run.user_id) returning * into v_index;

  for v_chunk in select value from jsonb_array_elements(p_chunks) loop
    if jsonb_typeof(v_chunk) is distinct from 'object'
       or (select array_agg(k order by k) from jsonb_object_keys(v_chunk) keys(k)) is distinct from
          array['accessEpoch','authority','byteLength','chunkId','chunkerRevision','endByte','locationRef',
            'logicalRegionId','payloadDigest','representationDigest','representationId','requiredForIds',
            'searchNormalizerRevision','searchProjection','sourceId','sourceVersionId','startByte','storageId',
            'text','trust','visibleToObjectiveIds']::text[]
       or v_chunk->>'sourceId' is distinct from v_source.source_id::text
       or v_chunk->>'sourceVersionId' is distinct from v_source.source_version_id::text
       or v_chunk->>'representationId' is distinct from v_source.representation_id::text
       or v_chunk->>'representationDigest' is distinct from v_source.representation_digest
       or v_chunk->>'accessEpoch' is distinct from v_source.source_access_epoch::text
       or v_chunk->>'authority' is distinct from 'user_supplied'
       or v_chunk->>'trust' is distinct from 'source_data'
       or v_chunk->>'chunkerRevision' is distinct from 'text-chunker-2048-v2'
       or v_chunk->>'searchNormalizerRevision' is distinct from 'unicode-nfkc-lower-v1'
       or v_chunk->>'logicalRegionId' is distinct from 'region.full'
       or v_chunk->>'locationRef' is distinct from 'location.full'
       or v_chunk->'visibleToObjectiveIds' is distinct from to_jsonb(v_objectives)
       or v_chunk->>'startByte' !~ '^(0|[1-9][0-9]{0,9})$'
       or v_chunk->>'endByte' !~ '^[1-9][0-9]{0,9}$'
       or v_chunk->>'byteLength' !~ '^[1-9][0-9]{0,3}$'
       or v_chunk->>'payloadDigest' !~ '^[0-9a-f]{64}$'
       or v_chunk->>'chunkId' !~ '^[0-9a-f]{64}$'
       or v_chunk->>'storageId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       or jsonb_typeof(v_chunk->'requiredForIds') is distinct from 'array'
       or jsonb_typeof(v_chunk->'text') is distinct from 'string'
       or jsonb_typeof(v_chunk->'searchProjection') is distinct from 'string' then
      raise exception 'CONTEXT_CHUNK_SCHEMA_INVALID' using errcode = 'P0001';
    end if;
    v_start := (v_chunk->>'startByte')::bigint;
    v_end := (v_chunk->>'endByte')::bigint;
    v_byte_length := (v_chunk->>'byteLength')::integer;
    v_text := v_chunk->>'text';
    if v_start >= v_end or v_end > octet_length(v_input_bytes) or v_end-v_start <> v_byte_length
       or v_byte_length > 4096 or octet_length(convert_to(v_text,'UTF8')) <> v_byte_length
       or octet_length(convert_to(v_chunk->>'searchProjection','UTF8')) > 65536 then
      raise exception 'CONTEXT_CHUNK_BOUNDS_INVALID' using errcode = 'P0001';
    end if;
    v_excerpt_bytes := substring(v_input_bytes from v_start+1 for v_byte_length);
    if v_excerpt_bytes <> convert_to(v_text,'UTF8')
       or encode(extensions.digest(v_excerpt_bytes,'sha256'),'hex') is distinct from v_chunk->>'payloadDigest' then
      raise exception 'CONTEXT_CHUNK_PAYLOAD_INVALID' using errcode = 'P0001';
    end if;
    v_chunk_digest := encode(extensions.digest(convert_to(
      '{"chunkerRevision":"text-chunker-2048-v2","endByte":' || v_end::text
      || ',"representationDigest":"' || v_source.representation_digest
      || '","representationId":"' || v_source.representation_id::text
      || '","sourceVersionId":"' || v_source.source_version_id::text
      || '","startByte":' || v_start::text || '}', 'UTF8'),'sha256'),'hex');
    v_storage_id := private.context_chunk_storage_id_v2(v_chunk_digest);
    if v_chunk_digest is distinct from v_chunk->>'chunkId'
       or v_storage_id is null or v_storage_id::text is distinct from v_chunk->>'storageId' then
      raise exception 'CONTEXT_CHUNK_IDENTITY_INVALID' using errcode = 'P0001';
    end if;
    select coalesce(array_agg(distinct req.value->>'id' order by req.value->>'id'),'{}'::text[])
      into v_expected_required
      from jsonb_array_elements(v_assessment.body->'requirements') req(value)
      cross join lateral jsonb_array_elements(req.value->'evidence') ev(value)
     where req.value->>'objectiveId' = any(v_objectives) and ev.value->>'kind' = 'span'
       and ev.value->>'sourceId' = v_source.source_id::text
       and ev.value->>'sha256' = v_source.representation_digest
       and (ev.value->>'startByte')::bigint < v_end and (ev.value->>'endByte')::bigint > v_start;
    if v_chunk->'requiredForIds' is distinct from to_jsonb(v_expected_required) then
      raise exception 'CONTEXT_CHUNK_REQUIREMENT_BINDING_INVALID' using errcode = 'P0001';
    end if;
    insert into private.context_chunks(workspace_id,chunk_id,source_version_id,representation_id,
      representation_digest,index_revision_id,start_byte,end_byte,excerpt,excerpt_digest,search_projection,locator)
    values(p_workspace_id,v_storage_id,v_source.source_version_id,v_source.representation_id,
      v_source.representation_digest,v_index.index_revision_id,v_start,v_end,v_text,
      v_chunk->>'payloadDigest',v_chunk->>'searchProjection',jsonb_build_object(
        'logicalRegionId',v_chunk->>'logicalRegionId','sourceLocationRef',v_chunk->>'locationRef'));
    v_inserted := v_inserted+1;
  end loop;
  if v_inserted <> v_count then raise exception 'CONTEXT_INDEX_COUNT_MISMATCH' using errcode = 'P0001'; end if;
  update private.context_index_revisions set state='complete',actual_chunk_count=v_inserted,
      build_digest=p_build_digest,completed_at=clock_timestamp()
   where workspace_id=p_workspace_id and index_revision_id=v_index.index_revision_id;
  return jsonb_build_object('schemaVersion',1,'indexRevisionId',v_index.index_revision_id,
    'buildDigest',p_build_digest,'chunkCount',v_inserted,'reused',false);
end
$$;

alter function private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)
  owner to noitra_rpc_owner;
revoke all on function private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)
  from public,anon,authenticated,noitra_web;
grant execute on function private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)
  to noitra_worker;
reset role;
commit;
