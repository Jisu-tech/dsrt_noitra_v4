-- Fenced, source-verified publication of immutable task-text chunks.
set local role noitra_rpc_owner;

create function private.context_chunk_storage_id_v2(p_chunk_digest text)
returns uuid language plpgsql immutable strict set search_path = '' as $$
declare
  v_hex text;
  v_variant integer;
begin
  if p_chunk_digest !~ '^[0-9a-f]{64}$' then return null; end if;
  v_hex := substr(p_chunk_digest, 1, 32);
  v_hex := overlay(v_hex placing '8' from 13 for 1);
  v_variant := ((get_byte(decode(v_hex, 'hex'), 8) >> 4) & 3) | 8;
  v_hex := overlay(v_hex placing to_hex(v_variant) from 17 for 1);
  return (substr(v_hex, 1, 8) || '-' || substr(v_hex, 9, 4) || '-'
    || substr(v_hex, 13, 4) || '-' || substr(v_hex, 17, 4) || '-' || substr(v_hex, 21, 12))::uuid;
end
$$;

create function private.publish_context_index(
  p_worker uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_lane_id uuid,
  p_job_id uuid,
  p_fence bigint,
  p_chunks jsonb,
  p_canonical_chunks bytea,
  p_build_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_job public.assessment_orchestration_jobs%rowtype;
  v_pins public.assessment_pipeline_pins%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
  v_source private.context_source_versions%rowtype;
  v_input jsonb;
  v_prompt text;
  v_source_bytes bytea;
  v_membership_epoch bigint;
  v_revision text;
  v_index private.context_index_revisions%rowtype;
  v_chunk jsonb;
  v_objectives text[];
  v_expected_required text[];
  v_source_digest text;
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
     or p_job_id is null or p_fence is null or p_fence < 1
     or p_chunks is null or jsonb_typeof(p_chunks) is distinct from 'array' then
    raise exception 'CONTEXT_INDEX_REQUEST_INVALID' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_chunks) not between 1 and 512
     or p_canonical_chunks is null or octet_length(p_canonical_chunks) not between 1 and 524288
     or p_build_digest is null or p_build_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'CONTEXT_INDEX_REQUEST_INVALID' using errcode = 'P0001';
  end if;
  if convert_from(p_canonical_chunks, 'UTF8')::jsonb is distinct from p_chunks
     or encode(extensions.digest(p_canonical_chunks, 'sha256'), 'hex') is distinct from p_build_digest then
    raise exception 'CONTEXT_INDEX_DIGEST_INVALID' using errcode = 'P0001';
  end if;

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

  select * into v_pins from public.assessment_pipeline_pins p
   where p.workspace_id = p_workspace_id and p.run_id = p_run_id for share;
  if not found or not exists (select 1 from public.assessment_preflight_results pf
      where pf.workspace_id = p_workspace_id and pf.run_id = p_run_id and pf.is_winner
        and pf.disposition = 'allowed' and pf.input_digest = v_pins.input_digest) then
    raise exception 'PREFLIGHT_NOT_ALLOWED' using errcode = 'P0001';
  end if;

  select a.* into v_assessment from public.assessment_stage_results a
   where a.workspace_id = p_workspace_id and a.run_id = p_run_id and a.lane_id = p_lane_id
     and a.stage_generation = v_job.stage_generation and a.is_winner
     and a.disposition in ('proceed', 'proceed_with_assumption', 'partial', 'restrict')
   for share;
  if not found or v_assessment.body_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_assessment.body->'decision'->>'kind' not in ('proceed', 'proceed_with_assumption', 'partial', 'restrict') then
    raise exception 'ASSESSMENT_DECISION_NOT_DISPATCHABLE' using errcode = 'P0001';
  end if;
  select array_agg(value order by value) into v_objectives
    from jsonb_array_elements_text(v_assessment.body->'decision'->'allowedIds') as ids(value);
  if v_objectives is null or cardinality(v_objectives) not between 1 and 8
     or cardinality(v_objectives) <> (select count(distinct item)::integer from unnest(v_objectives) as allowed(item)) then
    raise exception 'ASSESSMENT_OBJECTIVE_SCOPE_INVALID' using errcode = 'P0001';
  end if;

  select i.payload into v_input from public.input_snapshots i
   where i.workspace_id = p_workspace_id and i.id = v_run.input_id
     and i.digest = v_pins.input_digest for share;
  if not found or v_input->'taskTextSource'->>'kind' is distinct from 'prompt'
     or jsonb_typeof(v_input->'attachments') is distinct from 'array'
     or jsonb_typeof(v_input->'originalText') is distinct from 'string' then
    raise exception 'UNSUPPORTED_CONTEXT_INPUT' using errcode = 'P0001';
  end if;
  if jsonb_array_length(v_input->'attachments') <> 0 then
    raise exception 'UNSUPPORTED_CONTEXT_INPUT' using errcode = 'P0001';
  end if;
  v_prompt := v_input->>'originalText';
  v_source_bytes := convert_to(v_prompt, 'UTF8');
  v_source_digest := encode(extensions.digest(v_source_bytes, 'sha256'), 'hex');
  if octet_length(v_source_bytes) not between 1 and 16384 then
    raise exception 'CONTEXT_SOURCE_SIZE_INVALID' using errcode = 'P0001';
  end if;

  select s.* into v_source from private.context_source_versions s
   where s.workspace_id = p_workspace_id and s.source_id = p_run_id
     and s.source_version_id = p_run_id and s.source_kind = 'task'
     and s.representation_id = v_run.input_id and s.representation_digest = v_source_digest
     and s.source_access_epoch = 0 and s.authority = 'user_supplied'
     and s.metadata->>'assessmentSourceId' = 'prompt.original' for share;
  if not found or not exists (select 1 from private.context_task_source_refs t
      where t.workspace_id = p_workspace_id and t.source_version_id = p_run_id and t.input_id = v_run.input_id) then
    raise exception 'TASK_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select m.epoch into v_membership_epoch from public.memberships m
   join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = v_run.user_id and m.state = 'active'
   for share of m, w;
  if not found or v_membership_epoch > 9007199254740991 then
    raise exception 'MEMBERSHIP_REVOKED' using errcode = 'P0001';
  end if;

  select g.* into v_grant from private.context_source_grants g
   where g.workspace_id = p_workspace_id and g.source_version_id = p_run_id
     and g.principal_id = v_run.user_id and g.active
     and 'retrieval' = any(g.allowed_purposes)
     and (g.expires_at is null or g.expires_at > statement_timestamp()) for share;
  if not found or v_grant.grant_epoch > 9007199254740991 then
    raise exception 'CONTEXT_SOURCE_GRANT_REVOKED' using errcode = 'P0001';
  end if;

  v_revision := 'text-chunker-2048-v2:' || p_run_id::text;
  v_count := jsonb_array_length(p_chunks);
  select * into v_index from private.context_index_revisions r
   where r.workspace_id = p_workspace_id and r.revision = v_revision for update;
  if found then
    if v_index.state = 'complete' and v_index.expected_chunk_count = v_count
       and v_index.actual_chunk_count = v_count and v_index.build_digest = p_build_digest
       and (select count(*) from private.context_chunks c
         where c.workspace_id = p_workspace_id and c.source_version_id = p_run_id
           and c.index_revision_id = v_index.index_revision_id) = v_count then
      return jsonb_build_object('schemaVersion', 1, 'indexRevisionId', v_index.index_revision_id,
        'buildDigest', p_build_digest, 'chunkCount', v_count, 'reused', true);
    end if;
    raise exception 'CONTEXT_INDEX_REVISION_CONFLICT' using errcode = 'P0001';
  end if;

  insert into private.context_index_revisions(workspace_id, revision, tokenizer_revision,
      normalizer_revision, engine_profile, state, expected_chunk_count, created_by)
  values (p_workspace_id, v_revision, 'unicode-nfkc-lower-tokenizer-v1',
      'unicode-nfkc-lower-v1', 'text-chunker-2048-v2', 'building', v_count, v_run.user_id)
  returning * into v_index;

  for v_chunk in select value from jsonb_array_elements(p_chunks) loop
    if jsonb_typeof(v_chunk) is distinct from 'object' then
      raise exception 'CONTEXT_CHUNK_SCHEMA_INVALID' using errcode = 'P0001';
    end if;
    if (select array_agg(k order by k) from jsonb_object_keys(v_chunk) as keys(k)) is distinct from
          array['accessEpoch','authority','byteLength','chunkId','chunkerRevision','endByte','locationRef',
            'logicalRegionId','payloadDigest','representationDigest','representationId','requiredForIds',
            'searchNormalizerRevision','searchProjection','sourceId','sourceVersionId','startByte','storageId',
            'text','trust','visibleToObjectiveIds']::text[]
       or v_chunk->>'sourceId' is distinct from p_run_id::text
       or v_chunk->>'sourceVersionId' is distinct from p_run_id::text
       or v_chunk->>'representationId' is distinct from v_run.input_id::text
       or v_chunk->>'representationDigest' is distinct from v_source_digest
       or v_chunk->>'accessEpoch' is distinct from '0'
       or v_chunk->>'authority' is distinct from 'user_supplied'
       or v_chunk->>'trust' is distinct from 'task_instruction'
       or v_chunk->>'chunkerRevision' is distinct from 'text-chunker-2048-v2'
       or v_chunk->>'searchNormalizerRevision' is distinct from 'unicode-nfkc-lower-v1'
       or v_chunk->>'logicalRegionId' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or v_chunk->>'locationRef' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or v_chunk->>'logicalRegionId' is distinct from 'region.full'
       or v_chunk->>'locationRef' is distinct from 'location.full'
       or v_chunk->>'startByte' !~ '^(0|[1-9][0-9]{0,9})$'
       or v_chunk->>'endByte' !~ '^[1-9][0-9]{0,9}$'
       or v_chunk->>'byteLength' !~ '^[1-9][0-9]{0,3}$'
       or v_chunk->>'payloadDigest' !~ '^[0-9a-f]{64}$'
       or v_chunk->>'chunkId' !~ '^[0-9a-f]{64}$'
       or v_chunk->>'storageId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       or jsonb_typeof(v_chunk->'visibleToObjectiveIds') is distinct from 'array'
       or v_chunk->'visibleToObjectiveIds' is distinct from to_jsonb(v_objectives)
       or jsonb_typeof(v_chunk->'requiredForIds') is distinct from 'array'
       or jsonb_typeof(v_chunk->'text') is distinct from 'string'
       or jsonb_typeof(v_chunk->'searchProjection') is distinct from 'string' then
      raise exception 'CONTEXT_CHUNK_SCHEMA_INVALID' using errcode = 'P0001';
    end if;

    v_start := (v_chunk->>'startByte')::bigint;
    v_end := (v_chunk->>'endByte')::bigint;
    v_byte_length := (v_chunk->>'byteLength')::integer;
    v_text := v_chunk->>'text';
    if v_start >= v_end or v_end > octet_length(v_source_bytes)
       or v_end - v_start <> v_byte_length or v_byte_length > 4096
       or octet_length(convert_to(v_text, 'UTF8')) <> v_byte_length
       or octet_length(convert_to(v_chunk->>'searchProjection', 'UTF8')) > 65536 then
      raise exception 'CONTEXT_CHUNK_BOUNDS_INVALID' using errcode = 'P0001';
    end if;
    v_excerpt_bytes := substring(v_source_bytes from v_start + 1 for v_byte_length);
    if v_excerpt_bytes <> convert_to(v_text, 'UTF8')
       or encode(extensions.digest(v_excerpt_bytes, 'sha256'), 'hex') is distinct from v_chunk->>'payloadDigest' then
      raise exception 'CONTEXT_CHUNK_PAYLOAD_INVALID' using errcode = 'P0001';
    end if;

    v_chunk_digest := encode(extensions.digest(convert_to(
      '{"chunkerRevision":"text-chunker-2048-v2","endByte":' || v_end::text
      || ',"representationDigest":"' || v_source_digest || '","representationId":"' || v_run.input_id::text
      || '","sourceVersionId":"' || p_run_id::text || '","startByte":' || v_start::text || '}', 'UTF8'), 'sha256'), 'hex');
    v_storage_id := private.context_chunk_storage_id_v2(v_chunk_digest);
    if v_chunk_digest is distinct from v_chunk->>'chunkId'
       or v_storage_id is null or v_storage_id::text is distinct from v_chunk->>'storageId' then
      raise exception 'CONTEXT_CHUNK_IDENTITY_INVALID' using errcode = 'P0001';
    end if;

    select coalesce(array_agg(distinct req.value->>'id' order by req.value->>'id'), '{}'::text[])
      into v_expected_required
      from jsonb_array_elements(v_assessment.body->'requirements') req(value)
      cross join lateral jsonb_array_elements(req.value->'evidence') ev(value)
     where req.value->>'objectiveId' = any(v_objectives)
       and ev.value->>'kind' = 'span'
       and ev.value->>'sourceId' = 'prompt.original'
       and ev.value->>'sha256' = v_source_digest
       and (ev.value->>'startByte')::bigint < v_end
       and (ev.value->>'endByte')::bigint > v_start;
    if v_chunk->'requiredForIds' is distinct from to_jsonb(v_expected_required) then
      raise exception 'CONTEXT_CHUNK_REQUIREMENT_BINDING_INVALID' using errcode = 'P0001';
    end if;

    insert into private.context_chunks(workspace_id, chunk_id, source_version_id,
      representation_id, representation_digest, index_revision_id, start_byte, end_byte,
      excerpt, excerpt_digest, search_projection, locator)
    values (p_workspace_id, v_storage_id, p_run_id, v_run.input_id, v_source_digest,
      v_index.index_revision_id, v_start, v_end, v_text, v_chunk->>'payloadDigest',
      v_chunk->>'searchProjection', jsonb_build_object(
        'logicalRegionId', v_chunk->>'logicalRegionId',
        'sourceLocationRef', v_chunk->>'locationRef'));
    v_inserted := v_inserted + 1;
  end loop;

  if v_inserted <> v_count then raise exception 'CONTEXT_INDEX_COUNT_MISMATCH' using errcode = 'P0001'; end if;
  update private.context_index_revisions set state = 'complete', actual_chunk_count = v_inserted,
      build_digest = p_build_digest, completed_at = clock_timestamp()
   where workspace_id = p_workspace_id and index_revision_id = v_index.index_revision_id;

  return jsonb_build_object('schemaVersion', 1, 'indexRevisionId', v_index.index_revision_id,
    'buildDigest', p_build_digest, 'chunkCount', v_inserted, 'reused', false);
end
$$;

revoke all on function private.context_chunk_storage_id_v2(text) from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.publish_context_index(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text)
  from public, anon, authenticated, noitra_web;
alter function private.publish_context_index(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text)
  owner to noitra_rpc_owner;
grant execute on function private.publish_context_index(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text)
  to noitra_worker;

reset role;
