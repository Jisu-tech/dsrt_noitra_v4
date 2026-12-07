-- Bind every staged model attempt to the exact direct predecessor artifacts
-- consumed by its prompt, then recheck that set when a send permit is created.
begin;

grant select on private.execution_node_jobs, private.execution_node_artifacts,
  private.execution_attempts, private.execution_send_permits to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.execution_request_input_artifacts_shape_v1(p_proof jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare v_item jsonb; v_previous text;
begin
  if jsonb_typeof(p_proof) is distinct from 'object' then return false; end if;
  if not (p_proof ? 'inputArtifacts') then return true; end if;
  if jsonb_typeof(p_proof->'inputArtifacts') is distinct from 'array'
     or jsonb_array_length(p_proof->'inputArtifacts') > 15 then return false; end if;
  for v_item in select value from jsonb_array_elements(p_proof->'inputArtifacts') loop
    if jsonb_typeof(v_item) is distinct from 'object'
       or v_item - array['nodeId','artifactDigest']::text[] <> '{}'::jsonb
       or v_item ?& array['nodeId','artifactDigest'] is not true
       or v_item->>'nodeId' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or v_item->>'artifactDigest' !~ '^[0-9a-f]{64}$'
       or (v_previous is not null and v_previous >= v_item->>'nodeId') then
      return false;
    end if;
    v_previous := v_item->>'nodeId';
  end loop;
  return true;
end
$$;

alter table private.execution_attempts drop constraint execution_attempts_check;
alter table private.execution_attempts add constraint execution_attempts_check check (
  convert_from(canonical_proof_body, 'UTF8')::jsonb = request_proof_body
  and encode(extensions.digest(canonical_proof_body, 'sha256'), 'hex') = request_proof_digest
  and request_proof_body->>'schemaVersion' = '1'
  and request_proof_body ?& array[
    'schemaVersion','workspaceId','runId','laneId','attemptId','nodeId','bindingGeneration',
    'attemptOrdinal','adapterRevision','providerId','modelIdentityId','requestedModelId',
    'operation','dataPolicyDigest','dataClassificationDigest','requiredDataClasses',
    'endpointConfigDigest','deploymentRevisionId','routeBindingDigest','credentialSourceKind',
    'credentialEpoch','requestPayloadDigest','requestPayloadBytes','maxRequestPayloadBytes',
    'inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens',
    'contextWindowTokens','tokenCountMethod','tokenCountMethodRevision','tokenizerRevision',
    'tokenCountEvidenceDigest','outputSchemaDigest','outputSchemaValidatorRevision',
    'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc'
  ]
  and request_proof_body - array[
    'schemaVersion','workspaceId','runId','laneId','attemptId','nodeId','bindingGeneration',
    'attemptOrdinal','adapterRevision','providerId','modelIdentityId','requestedModelId',
    'operation','dataPolicyDigest','dataClassificationDigest','requiredDataClasses',
    'endpointConfigDigest','deploymentRevisionId','routeBindingDigest','credentialSourceKind',
    'credentialEpoch','requestPayloadDigest','requestPayloadBytes','maxRequestPayloadBytes',
    'inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens',
    'contextWindowTokens','tokenCountMethod','tokenCountMethodRevision','tokenizerRevision',
    'tokenCountEvidenceDigest','outputSchemaDigest','outputSchemaValidatorRevision',
    'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc','inputArtifacts'
  ]::text[] = '{}'::jsonb
  and private.execution_request_input_artifacts_shape_v1(request_proof_body)
  and request_proof_body->>'workspaceId' = workspace_id::text
  and request_proof_body->>'runId' = run_id::text
  and request_proof_body->>'laneId' = lane_id::text
  and request_proof_body->>'attemptId' = attempt_id::text
  and request_proof_body->>'nodeId' = node_id
  and request_proof_body->>'bindingGeneration' = stage_generation::text
  and request_proof_body->>'attemptOrdinal' = attempt_ordinal::text
  and request_proof_body->>'operation' ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
  and request_proof_body->>'routeBindingDigest' = route_binding_digest
  and ((request_proof_body->>'outputSchemaDigest' is null)
    = (request_proof_body->>'outputSchemaValidatorRevision' is null))
  and (request_proof_body->>'tokenCountMethod' <> 'exact_tokenizer'
    or request_proof_body->>'tokenizerRevision' is not null)
  and request_proof_body->>'requestPayloadDigest' = request_payload_digest
  and request_proof_body->>'requestPayloadBytes' = request_payload_bytes::text
  and (request_proof_body->>'deadlineUtc')::timestamptz = deadline_at
  and request_payload_bytes <= (request_proof_body->>'maxRequestPayloadBytes')::integer
  and (request_proof_body->>'inputTokenUpperBound')::bigint <= (request_proof_body->>'maxInputTokens')::bigint
  and (request_proof_body->>'reservedOutputTokens')::bigint <= (request_proof_body->>'maxOutputTokens')::bigint
  and (request_proof_body->>'inputTokenUpperBound')::bigint
    + (request_proof_body->>'reservedOutputTokens')::bigint <= (request_proof_body->>'contextWindowTokens')::bigint
  and (request_proof_body->>'createdAtUtc')::timestamptz < deadline_at
  and not (request_proof_body ?| array['prompt','messages','requestPayload','credential','apiKey','secret'])
);

create function private.execution_attempt_input_artifacts_match_v1(
  p_workspace_id uuid, p_run_id uuid, p_lane_id uuid, p_route_binding_id uuid,
  p_stage_generation bigint, p_node_id text, p_worker_id uuid, p_lease_fence bigint,
  p_request_proof_body jsonb
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_expected jsonb;
  v_expected_count integer;
begin
  if p_workspace_id is null or p_run_id is null or p_lane_id is null
     or p_route_binding_id is null or p_stage_generation is null or p_node_id is null
     or p_worker_id is null or p_lease_fence is null or p_request_proof_body is null
     or jsonb_typeof(p_request_proof_body->'inputArtifacts') is distinct from 'array' then
    return false;
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.route_binding_id=p_route_binding_id
     and j.run_id=p_run_id and j.lane_id=p_lane_id and j.stage_generation=p_stage_generation
     and j.node_id=p_node_id;
  if not found or v_job.execution_kind <> 'model' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker_id or v_job.fence <> p_lease_fence
     or v_job.lease_until <= clock_timestamp() then
    return false;
  end if;
  select count(*)::integer, coalesce(jsonb_agg(jsonb_build_object(
      'nodeId',parent.node_id,'artifactDigest',artifact.artifact_digest
    ) order by parent.node_id), '[]'::jsonb)
    into v_expected_count,v_expected
    from unnest(v_job.depends_on) dependency(node_id)
    join private.execution_node_jobs parent on parent.workspace_id=v_job.workspace_id
      and parent.route_binding_id=v_job.route_binding_id and parent.run_id=v_job.run_id
      and parent.lane_id=v_job.lane_id and parent.stage_generation=v_job.stage_generation
      and parent.node_id=dependency.node_id and parent.state='succeeded'
    join private.execution_node_artifacts artifact on artifact.workspace_id=parent.workspace_id
      and artifact.execution_job_id=parent.execution_job_id and artifact.route_binding_id=parent.route_binding_id
      and artifact.run_id=parent.run_id and artifact.lane_id=parent.lane_id
      and artifact.stage_generation=parent.stage_generation and artifact.node_id=parent.node_id;
  return v_expected_count = cardinality(v_job.depends_on)
    and p_request_proof_body->'inputArtifacts' = v_expected;
end
$$;

create function private.validate_execution_attempt_input_artifacts_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not private.execution_attempt_input_artifacts_match_v1(
    new.workspace_id,new.run_id,new.lane_id,new.route_binding_id,new.stage_generation,
    new.node_id,new.worker_id,new.lease_fence,new.request_proof_body) then
    raise exception 'EXECUTION_ATTEMPT_INPUT_ARTIFACTS_MISMATCH' using errcode='23514';
  end if;
  return new;
end
$$;
create trigger execution_attempt_input_artifacts_guard
  before insert on private.execution_attempts
  for each row execute function private.validate_execution_attempt_input_artifacts_v1();

create function private.validate_execution_send_permit_input_artifacts_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_proof jsonb;
begin
  select a.request_proof_body into v_proof from private.execution_attempts a
   where a.workspace_id=new.workspace_id and a.attempt_id=new.attempt_id
     and a.request_proof_digest=new.request_proof_digest and a.run_id=new.run_id
     and a.lane_id=new.lane_id and a.route_binding_id=new.route_binding_id
     and a.stage_generation=new.stage_generation and a.node_id=new.node_id
     and a.worker_id=new.worker_id and a.lease_fence=new.lease_fence;
  if not found or not private.execution_attempt_input_artifacts_match_v1(
    new.workspace_id,new.run_id,new.lane_id,new.route_binding_id,new.stage_generation,
    new.node_id,new.worker_id,new.lease_fence,v_proof) then
    raise exception 'EXECUTION_SEND_PERMIT_INPUT_ARTIFACTS_MISMATCH' using errcode='23514';
  end if;
  return new;
end
$$;
create trigger execution_send_permit_input_artifacts_guard
  before insert on private.execution_send_permits
  for each row execute function private.validate_execution_send_permit_input_artifacts_v1();

revoke all on function private.execution_attempt_input_artifacts_match_v1(uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,jsonb)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.validate_execution_attempt_input_artifacts_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.validate_execution_send_permit_input_artifacts_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.execution_attempt_input_artifacts_match_v1(uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,jsonb)
  to noitra_rpc_owner;
reset role;
commit;
