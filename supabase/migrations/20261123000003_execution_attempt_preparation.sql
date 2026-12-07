-- Persist the exact request proof and token-fit evidence before a one-use send permit
-- can be issued. Preparation is not provider authorization and performs no network I/O.
set local role noitra_rpc_owner;

alter table private.execution_attempts
  add column token_count_evidence_body jsonb,
  add column token_count_evidence_digest text,
  add column canonical_token_count_evidence bytea,
  add constraint execution_attempt_token_evidence_pair_check
    check ((token_count_evidence_body is null) = (canonical_token_count_evidence is null)
      and (token_count_evidence_body is null) = (token_count_evidence_digest is null)),
  add constraint execution_attempt_token_evidence_body_check
    check (token_count_evidence_body is null or (
      jsonb_typeof(token_count_evidence_body) = 'object'
      and octet_length(convert_to(token_count_evidence_body::text,'UTF8')) <= 16384
      and octet_length(canonical_token_count_evidence) between 1 and 16384
      and convert_from(canonical_token_count_evidence,'UTF8')::jsonb = token_count_evidence_body
      and encode(extensions.digest(canonical_token_count_evidence,'sha256'),'hex') = token_count_evidence_digest
      and token_count_evidence_body ?& array[
        'schemaVersion','requestPayloadDigest','method','methodRevision','tokenizerRevision',
        'inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens',
        'contextWindowTokens','measuredAtUtc','validUntilUtc'
      ]
      and token_count_evidence_body - array[
        'schemaVersion','requestPayloadDigest','method','methodRevision','tokenizerRevision',
        'inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens',
        'contextWindowTokens','measuredAtUtc','validUntilUtc'
      ]::text[] = '{}'::jsonb
      and token_count_evidence_body->>'schemaVersion' = '1'
      and token_count_evidence_digest ~ '^[0-9a-f]{64}$'
      and token_count_evidence_body->>'requestPayloadDigest' = request_proof_body->>'requestPayloadDigest'
      and token_count_evidence_body->>'method' = request_proof_body->>'tokenCountMethod'
      and token_count_evidence_body->>'methodRevision' = request_proof_body->>'tokenCountMethodRevision'
      and token_count_evidence_body->>'tokenizerRevision' is not distinct from request_proof_body->>'tokenizerRevision'
      and token_count_evidence_body->>'inputTokenUpperBound' = request_proof_body->>'inputTokenUpperBound'
      and token_count_evidence_body->>'maxInputTokens' = request_proof_body->>'maxInputTokens'
      and token_count_evidence_body->>'reservedOutputTokens' = request_proof_body->>'reservedOutputTokens'
      and token_count_evidence_body->>'maxOutputTokens' = request_proof_body->>'maxOutputTokens'
      and token_count_evidence_body->>'contextWindowTokens' = request_proof_body->>'contextWindowTokens'
      and token_count_evidence_digest = request_proof_body->>'tokenCountEvidenceDigest'
    )),
  add constraint execution_attempt_new_prepared_evidence_check
    check (token_count_evidence_body is not null or dispatch_state <> 'prepared') not valid;

create function private.guard_execution_attempt_evidence_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'EXECUTION_ATTEMPT_DELETE_FORBIDDEN' using errcode = '23514';
  end if;
  if row(
      new.workspace_id,new.attempt_id,new.run_id,new.lane_id,new.route_binding_id,
      new.route_binding_digest,new.stage_generation,new.node_id,new.attempt_ordinal,
      new.worker_id,new.lease_fence,new.request_proof_body,new.canonical_proof_body,
      new.request_proof_digest,new.request_payload_digest,new.request_payload_bytes,
      new.deadline_at,new.token_count_evidence_body,new.token_count_evidence_digest,
      new.canonical_token_count_evidence,new.created_at
    ) is distinct from row(
      old.workspace_id,old.attempt_id,old.run_id,old.lane_id,old.route_binding_id,
      old.route_binding_digest,old.stage_generation,old.node_id,old.attempt_ordinal,
      old.worker_id,old.lease_fence,old.request_proof_body,old.canonical_proof_body,
      old.request_proof_digest,old.request_payload_digest,old.request_payload_bytes,
      old.deadline_at,old.token_count_evidence_body,old.token_count_evidence_digest,
      old.canonical_token_count_evidence,old.created_at
    ) then
    raise exception 'EXECUTION_ATTEMPT_EVIDENCE_IMMUTABLE' using errcode = '23514';
  end if;
  return new;
end
$$;
create trigger execution_attempt_evidence_immutable
  before update or delete on private.execution_attempts
  for each row execute function private.guard_execution_attempt_evidence_immutable();

create function private.prepare_execution_attempt(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_attempt_ordinal smallint,
  p_request_proof_body jsonb,
  p_request_proof_digest text,
  p_canonical_request_proof bytea,
  p_request_payload_bytes integer,
  p_token_count_evidence_body jsonb,
  p_token_count_evidence_digest text,
  p_canonical_token_count_evidence bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_existing private.execution_attempts%rowtype;
  v_last_ordinal smallint;
  v_last_state text;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_attempt_ordinal is null or p_attempt_ordinal not between 1 and 5
     or p_request_proof_body is null or jsonb_typeof(p_request_proof_body) is distinct from 'object'
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_request_proof is null or octet_length(p_canonical_request_proof) not between 1 and 65536
     or convert_from(p_canonical_request_proof,'UTF8')::jsonb is distinct from p_request_proof_body
     or encode(extensions.digest(p_canonical_request_proof,'sha256'),'hex') !~ '^[0-9a-f]{64}$'
     or p_request_payload_bytes is null or p_request_payload_bytes not between 1 and 5242880
     or p_token_count_evidence_body is null or jsonb_typeof(p_token_count_evidence_body) is distinct from 'object'
     or p_token_count_evidence_digest is null or p_token_count_evidence_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_token_count_evidence is null
     or octet_length(p_canonical_token_count_evidence) not between 1 and 16384
     or convert_from(p_canonical_token_count_evidence,'UTF8')::jsonb is distinct from p_token_count_evidence_body then
    raise exception 'INVALID_EXECUTION_ATTEMPT_PREPARATION' using errcode = 'P0001';
  end if;
  if encode(extensions.digest(p_canonical_request_proof,'sha256'),'hex')
       is distinct from p_request_proof_digest
     or p_request_payload_bytes::text is distinct from p_request_proof_body->>'requestPayloadBytes'
     or encode(extensions.digest(p_canonical_token_count_evidence,'sha256'),'hex')
       is distinct from p_token_count_evidence_digest
     or p_attempt_id::text is distinct from p_request_proof_body->>'attemptId'
     or p_attempt_ordinal::text is distinct from p_request_proof_body->>'attemptOrdinal'
     or p_token_count_evidence_body->>'schemaVersion' is distinct from '1'
     or p_token_count_evidence_digest is distinct from p_request_proof_body->>'tokenCountEvidenceDigest' then
    raise exception 'EXECUTION_ATTEMPT_PROOF_MISMATCH' using errcode = '23514';
  end if;

  select * into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  if p_request_proof_body->>'workspaceId' is distinct from v_job.workspace_id::text
     or p_request_proof_body->>'runId' is distinct from v_job.run_id::text
     or p_request_proof_body->>'laneId' is distinct from v_job.lane_id::text
     or p_request_proof_body->>'nodeId' is distinct from v_job.node_id
     or p_request_proof_body->>'bindingGeneration' is distinct from v_job.stage_generation::text
     or p_request_proof_body->>'routeBindingDigest' is distinct from (
       select b.binding_digest from public.route_bindings b
        where b.workspace_id = v_job.workspace_id and b.route_binding_id = v_job.route_binding_id
          and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
          and b.stage_generation = v_job.stage_generation)
     or p_request_proof_body->>'attemptOrdinal' is distinct from p_attempt_ordinal::text then
    raise exception 'EXECUTION_ATTEMPT_SCOPE_MISMATCH' using errcode = '23514';
  end if;

  select * into v_run from public.runs r where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id for share;
  if not found or v_run.status not in ('queued','running')
     or not exists (select 1 from public.workspaces w where w.id = v_job.workspace_id and w.state = 'active')
     or not exists (select 1 from public.memberships m where m.workspace_id = v_job.workspace_id
       and m.user_id = v_run.user_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l where l.workspace_id = v_job.workspace_id
       and l.run_id = v_job.run_id and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q where q.workspace_id = v_job.workspace_id
       and q.run_id = v_job.run_id and q.lane_id = v_job.lane_id
       and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = v_job.workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_node from public.route_bound_nodes n where n.workspace_id = v_job.workspace_id
    and n.route_binding_id = v_job.route_binding_id and n.run_id = v_job.run_id
    and n.lane_id = v_job.lane_id and n.stage_generation = v_job.stage_generation
    and n.node_id = v_job.node_id for share;
  if not found or v_node.execution_kind <> 'model' or p_attempt_ordinal > v_node.attempt_max
     or v_node.bound_node->>'operation' is null
     or p_request_proof_body->>'operation' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
     or p_request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
     or (p_request_proof_body->>'deadlineUtc')::timestamptz > v_node.deadline_at
     or (p_request_proof_body->>'createdAtUtc')::timestamptz > clock_timestamp()
     or (p_token_count_evidence_body->>'measuredAtUtc')::timestamptz > (p_request_proof_body->>'createdAtUtc')::timestamptz
     or (p_token_count_evidence_body->>'validUntilUtc')::timestamptz <= clock_timestamp()
     or (p_request_proof_body->>'deadlineUtc')::timestamptz <= clock_timestamp()
     or p_token_count_evidence_body->>'requestPayloadDigest' is distinct from p_request_proof_body->>'requestPayloadDigest'
     or p_token_count_evidence_body->>'method' is distinct from p_request_proof_body->>'tokenCountMethod'
     or p_token_count_evidence_body->>'methodRevision' is distinct from p_request_proof_body->>'tokenCountMethodRevision'
     or p_token_count_evidence_body->>'tokenizerRevision' is distinct from p_request_proof_body->>'tokenizerRevision'
     or p_token_count_evidence_body->>'inputTokenUpperBound' is distinct from p_request_proof_body->>'inputTokenUpperBound'
     or p_token_count_evidence_body->>'maxInputTokens' is distinct from p_request_proof_body->>'maxInputTokens'
     or p_token_count_evidence_body->>'reservedOutputTokens' is distinct from p_request_proof_body->>'reservedOutputTokens'
     or p_token_count_evidence_body->>'maxOutputTokens' is distinct from p_request_proof_body->>'maxOutputTokens'
     or p_token_count_evidence_body->>'contextWindowTokens' is distinct from p_request_proof_body->>'contextWindowTokens' then
    raise exception 'EXECUTION_ATTEMPT_EVIDENCE_UNAVAILABLE' using errcode = '23514';
  end if;

  -- Serialize retries on the node job, then acknowledge only while the same
  -- worker lease and current parent authority still hold. This receipt never
  -- authorizes provider I/O.
  select * into v_existing from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id;
  if found then
    if v_existing.run_id = v_job.run_id and v_existing.lane_id = v_job.lane_id
       and v_existing.route_binding_id = v_job.route_binding_id
       and v_existing.stage_generation = v_job.stage_generation and v_existing.node_id = v_job.node_id
       and v_existing.worker_id = p_worker and v_existing.lease_fence = p_lease_fence
       and v_existing.attempt_ordinal = p_attempt_ordinal
       and v_existing.request_proof_digest = p_request_proof_digest
       and v_existing.request_proof_body = p_request_proof_body
       and v_existing.canonical_proof_body = p_canonical_request_proof
       and v_existing.token_count_evidence_body = p_token_count_evidence_body
       and v_existing.token_count_evidence_digest = p_token_count_evidence_digest
       and v_existing.canonical_token_count_evidence = p_canonical_token_count_evidence
       and v_existing.dispatch_state = 'prepared' and v_existing.content_state = 'none'
       and v_existing.settlement_state = 'unstarted' then
      return jsonb_build_object('schemaVersion',1,'attemptId',v_existing.attempt_id,
        'attemptOrdinal',v_existing.attempt_ordinal,'leaseFence',v_existing.lease_fence::text,
        'dispatch',v_existing.dispatch_state,'content',v_existing.content_state,
        'settlement',v_existing.settlement_state,'replayed',true);
    end if;
    raise exception 'EXECUTION_ATTEMPT_ID_CONFLICT' using errcode = 'P0001';
  end if;

  select max(a.attempt_ordinal), (array_agg(a.dispatch_state order by a.attempt_ordinal desc))[1]
    into v_last_ordinal,v_last_state
    from private.execution_attempts a where a.workspace_id = v_job.workspace_id
      and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
      and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
      and a.node_id = v_job.node_id;
  if coalesce(v_last_ordinal,0) + 1 <> p_attempt_ordinal
     or (v_last_state is not null and v_last_state not in ('known_not_sent','definitive_rejected')) then
    raise exception 'EXECUTION_RETRY_NOT_AUTHORIZED' using errcode = '23514';
  end if;

  insert into private.execution_attempts(
    workspace_id,attempt_id,run_id,lane_id,route_binding_id,route_binding_digest,
    stage_generation,node_id,attempt_ordinal,worker_id,lease_fence,
    request_proof_body,canonical_proof_body,request_proof_digest,request_payload_digest,
    request_payload_bytes,deadline_at,token_count_evidence_body,token_count_evidence_digest,
    canonical_token_count_evidence
  ) values (
    v_job.workspace_id,p_attempt_id,v_job.run_id,v_job.lane_id,v_job.route_binding_id,
    p_request_proof_body->>'routeBindingDigest',v_job.stage_generation,v_job.node_id,
    p_attempt_ordinal,p_worker,p_lease_fence,p_request_proof_body,p_canonical_request_proof,
    p_request_proof_digest,p_request_proof_body->>'requestPayloadDigest',
    p_request_payload_bytes,(p_request_proof_body->>'deadlineUtc')::timestamptz,
    p_token_count_evidence_body,p_token_count_evidence_digest,p_canonical_token_count_evidence
  );
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
  ) values (v_job.workspace_id,p_attempt_id,1,'prepared','prepared','none','unstarted');
  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,
    'attemptOrdinal',p_attempt_ordinal,'leaseFence',p_lease_fence::text,
    'dispatch','prepared','content','none','settlement','unstarted','replayed',false);
end
$$;

alter function private.prepare_execution_attempt(uuid,uuid,uuid,bigint,uuid,smallint,jsonb,text,bytea,integer,jsonb,text,bytea)
  owner to noitra_rpc_owner;
alter function private.guard_execution_attempt_evidence_immutable() owner to noitra_rpc_owner;
revoke all on function private.guard_execution_attempt_evidence_immutable()
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.prepare_execution_attempt(uuid,uuid,uuid,bigint,uuid,smallint,jsonb,text,bytea,integer,jsonb,text,bytea)
  from public,anon,authenticated,noitra_web;
grant execute on function private.prepare_execution_attempt(uuid,uuid,uuid,bigint,uuid,smallint,jsonb,text,bytea,integer,jsonb,text,bytea)
  to noitra_worker;
reset role;
