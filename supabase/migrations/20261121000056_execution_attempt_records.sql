-- N4-08 immutable request proofs, fenced attempts, single-use permit records,
-- and content-free attempt/permit history. No provider send RPC is enabled here.
grant select, references on public.route_bindings, public.route_bound_nodes to noitra_rpc_owner;
grant execute on function private.reject_append_only_change() to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.execution_attempts (
  workspace_id uuid not null,
  attempt_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  route_binding_id uuid not null,
  route_binding_digest text not null check (route_binding_digest ~ '^[0-9a-f]{64}$'),
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  attempt_ordinal smallint not null check (attempt_ordinal between 1 and 5),
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  dispatch_state text not null default 'prepared' check (dispatch_state in (
    'prepared','send_permitted','acceptance_observed','known_not_sent',
    'definitive_rejected','unknown','finished'
  )),
  content_state text not null default 'none' check (content_state in (
    'none','buffering','candidate_ready','truncated','refused','invalid','withheld'
  )),
  settlement_state text not null default 'unstarted' check (settlement_state in (
    'unstarted','reserved','estimated','pending','settled','adjusted'
  )),
  request_proof_body jsonb not null check (jsonb_typeof(request_proof_body) = 'object'
    and octet_length(convert_to(request_proof_body::text, 'UTF8')) <= 65536),
  canonical_proof_body bytea not null check (octet_length(canonical_proof_body) between 1 and 65536),
  request_proof_digest text not null check (request_proof_digest ~ '^[0-9a-f]{64}$'),
  request_payload_digest text not null check (request_payload_digest ~ '^[0-9a-f]{64}$'),
  request_payload_bytes integer not null check (request_payload_bytes between 1 and 5242880),
  deadline_at timestamptz not null,
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  candidate_manifest jsonb check (candidate_manifest is null or
    (jsonb_typeof(candidate_manifest) = 'object' and octet_length(convert_to(candidate_manifest::text, 'UTF8')) <= 16384)),
  canonical_candidate_body bytea check (canonical_candidate_body is null or
    octet_length(canonical_candidate_body) between 1 and 16384),
  candidate_object_ref uuid,
  candidate_digest text check (candidate_digest is null or candidate_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  primary key (workspace_id, attempt_id),
  unique (workspace_id, run_id, lane_id, route_binding_id, stage_generation, node_id, attempt_ordinal),
  unique (workspace_id, attempt_id, run_id, lane_id, route_binding_id, stage_generation,
    node_id, attempt_ordinal, worker_id, lease_fence, request_proof_digest, route_binding_digest),
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation)
    references public.route_bindings(workspace_id, route_binding_id, run_id, lane_id, stage_generation) on delete restrict,
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    references public.route_bound_nodes(workspace_id, route_binding_id, run_id, lane_id, stage_generation, node_id) on delete restrict,
  check (convert_from(canonical_proof_body, 'UTF8')::jsonb = request_proof_body),
  check (encode(extensions.digest(canonical_proof_body, 'sha256'), 'hex') = request_proof_digest),
  check (request_proof_body->>'schemaVersion' = '1'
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
      'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc'
    ]::text[] = '{}'::jsonb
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
    and not (request_proof_body ?| array['prompt','messages','requestPayload','credential','apiKey','secret'])),
  check ((candidate_manifest is null) = (candidate_object_ref is null)
    and (candidate_manifest is null) = (candidate_digest is null)
    and (candidate_manifest is null) = (canonical_candidate_body is null)
    and ((content_state = 'candidate_ready') = (candidate_manifest is not null))
    and (candidate_manifest is null or dispatch_state = 'finished')),
  check ((candidate_manifest is null or (
    convert_from(canonical_candidate_body, 'UTF8')::jsonb = candidate_manifest->'body'
    and encode(extensions.digest(canonical_candidate_body, 'sha256'), 'hex') = candidate_manifest->>'digest'
  )) is true),
  check ((candidate_manifest is null or case when jsonb_typeof(candidate_manifest) = 'object' then
    candidate_manifest->>'schemaVersion' = '1'
    and candidate_manifest ?& array['schemaVersion','body','digest']
    and candidate_manifest - array['schemaVersion','body','digest']::text[] = '{}'::jsonb
    and candidate_manifest->>'digest' ~ '^[0-9a-f]{64}$'
    and case when jsonb_typeof(candidate_manifest->'body') = 'object' then
      candidate_manifest->'body' ?& array[
        'schemaVersion','artifactId','objectRef','workspaceId','runId','laneId','attemptId',
        'nodeId','bindingGeneration','requestProofDigest','finish','observedModels',
        'contentSha256','byteLength','declaredMediaType','schemaValidation'
      ]
    and (candidate_manifest->'body') - array[
        'schemaVersion','artifactId','objectRef','workspaceId','runId','laneId','attemptId',
        'nodeId','bindingGeneration','requestProofDigest','finish','observedModels',
        'contentSha256','byteLength','declaredMediaType','schemaValidation'
      ]::text[] = '{}'::jsonb
      and candidate_manifest->'body'->>'schemaVersion' = '1'
      and candidate_manifest->'body'->>'objectRef' = candidate_object_ref::text
      and candidate_manifest->'body'->>'workspaceId' = workspace_id::text
      and candidate_manifest->'body'->>'runId' = run_id::text
      and candidate_manifest->'body'->>'laneId' = lane_id::text
      and candidate_manifest->'body'->>'attemptId' = attempt_id::text
      and candidate_manifest->'body'->>'nodeId' = node_id
      and candidate_manifest->'body'->>'bindingGeneration' = stage_generation::text
      and candidate_manifest->'body'->>'requestProofDigest' = request_proof_digest
      and candidate_manifest->'body'->>'finish' = 'complete'
      and candidate_manifest->'body'->>'contentSha256' = candidate_digest
      and candidate_manifest->'body'->>'declaredMediaType' in ('text/plain','application/json')
      and case when candidate_manifest->'body'->>'byteLength' ~ '^[1-9][0-9]{0,6}$'
        then (candidate_manifest->'body'->>'byteLength')::integer between 1 and 2097152 else false end
      and case when jsonb_typeof(candidate_manifest->'body'->'observedModels') = 'array'
        then jsonb_array_length(candidate_manifest->'body'->'observedModels') between 0 and 2 else false end
      and case when request_proof_body->>'outputSchemaDigest' is null then
        candidate_manifest->'body'->'schemaValidation' = 'null'::jsonb
        else jsonb_typeof(candidate_manifest->'body'->'schemaValidation') = 'object'
          and candidate_manifest->'body'->'schemaValidation' ?& array[
            'schemaDigest','validatorRevision','validatedContentSha256','verdict'
          ]
          and (candidate_manifest->'body'->'schemaValidation') - array[
            'schemaDigest','validatorRevision','validatedContentSha256','verdict'
          ]::text[] = '{}'::jsonb
          and candidate_manifest->'body'->'schemaValidation'->>'schemaDigest' = request_proof_body->>'outputSchemaDigest'
          and candidate_manifest->'body'->'schemaValidation'->>'validatorRevision' = request_proof_body->>'outputSchemaValidatorRevision'
          and candidate_manifest->'body'->'schemaValidation'->>'validatedContentSha256' = candidate_digest
          and candidate_manifest->'body'->'schemaValidation'->>'verdict' = 'pass'
      end
      else false end
    else false end) is true),
  check ((dispatch_state in ('known_not_sent','definitive_rejected','unknown','finished')) = (finished_at is not null)),
  check (finished_at is null or finished_at >= created_at),
  check (updated_at >= created_at)
);

create index execution_attempts_node_history
  on private.execution_attempts(workspace_id, run_id, lane_id, node_id, stage_generation, attempt_ordinal);
create index execution_attempts_unresolved
  on private.execution_attempts(workspace_id, updated_at, attempt_id)
  where dispatch_state in ('send_permitted','acceptance_observed','unknown')
     or settlement_state in ('estimated','pending');

-- route_bindings has an immutable digest column but its published composite key
-- does not include that digest. Validate the digest against the referenced row
-- without altering the pre-existing route_bindings key or ownership.
create function private.validate_execution_attempt_route_binding()
returns trigger language plpgsql set search_path = '' as $$
declare v_binding_digest text; v_node public.route_bound_nodes%rowtype;
begin
  select b.binding_digest into v_binding_digest
    from public.route_bindings b
   where b.workspace_id = new.workspace_id
     and b.route_binding_id = new.route_binding_id
     and b.run_id = new.run_id
     and b.lane_id = new.lane_id
     and b.stage_generation = new.stage_generation;

  if not found then
    raise exception 'EXECUTION_ROUTE_BINDING_NOT_FOUND' using errcode = '23503';
  end if;
  if v_binding_digest <> new.route_binding_digest then
    raise exception 'EXECUTION_ROUTE_BINDING_DIGEST_MISMATCH' using errcode = '23514';
  end if;

  select n.* into v_node
    from public.route_bound_nodes n
   where n.workspace_id = new.workspace_id
     and n.route_binding_id = new.route_binding_id
     and n.run_id = new.run_id
     and n.lane_id = new.lane_id
     and n.stage_generation = new.stage_generation
     and n.node_id = new.node_id;
  if not found then
    raise exception 'EXECUTION_ROUTE_NODE_NOT_FOUND' using errcode = '23503';
  end if;
  if v_node.execution_kind <> 'model'
     or new.attempt_ordinal > v_node.attempt_max
     or v_node.credential_source_kind is distinct from new.request_proof_body->>'credentialSourceKind'
     or new.request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_node.credential_epoch::text is distinct from new.request_proof_body->>'credentialEpoch'
     or v_node.input_upper is null
     or (new.request_proof_body->>'maxInputTokens')::numeric > v_node.input_upper::numeric
     or v_node.output_upper is null
     or (new.request_proof_body->>'maxOutputTokens')::numeric > v_node.output_upper::numeric
     or (new.request_proof_body->>'deadlineUtc')::timestamptz > v_node.deadline_at then
    raise exception 'EXECUTION_REQUEST_EXCEEDS_BOUND_NODE' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger execution_attempt_route_binding_guard
  before insert on private.execution_attempts
  for each row execute function private.validate_execution_attempt_route_binding();

create table private.execution_send_permits (
  workspace_id uuid not null,
  permit_id uuid not null default gen_random_uuid(),
  attempt_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  route_binding_id uuid not null,
  stage_generation bigint not null,
  node_id text not null,
  attempt_ordinal smallint not null,
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  request_proof_digest text not null check (request_proof_digest ~ '^[0-9a-f]{64}$'),
  route_binding_digest text not null check (route_binding_digest ~ '^[0-9a-f]{64}$'),
  state text not null default 'issued' check (state in ('issued','consumed','expired_unused')),
  issued_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  expired_at timestamptz,
  primary key (workspace_id, permit_id),
  unique (workspace_id, attempt_id),
  unique (workspace_id, permit_id, attempt_id),
  unique (workspace_id, permit_id, attempt_id, run_id, lane_id, route_binding_id,
    route_binding_digest, stage_generation, node_id, attempt_ordinal, worker_id, lease_fence, request_proof_digest),
  foreign key (workspace_id, attempt_id, run_id, lane_id, route_binding_id, stage_generation,
    node_id, attempt_ordinal, worker_id, lease_fence, request_proof_digest, route_binding_digest)
    references private.execution_attempts(workspace_id, attempt_id, run_id, lane_id, route_binding_id,
      stage_generation, node_id, attempt_ordinal, worker_id, lease_fence, request_proof_digest, route_binding_digest) on delete restrict,
  check (expires_at > issued_at and expires_at <= issued_at + interval '2 seconds'),
  check ((state = 'issued' and consumed_at is null and expired_at is null)
    or (state = 'consumed' and consumed_at >= issued_at and consumed_at < expires_at and expired_at is null)
    or (state = 'expired_unused' and consumed_at is null and expired_at >= expires_at))
);

create index execution_send_permits_expiry
  on private.execution_send_permits(expires_at, workspace_id, permit_id) where state = 'issued';

create table private.execution_attempt_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  attempt_id uuid not null,
  event_seq integer not null check (event_seq > 0),
  event_type text not null check (event_type in (
    'prepared','send_permitted','acceptance_observed','known_not_sent',
    'definitive_rejected','unknown','finished','candidate_staged','settlement_updated'
  )),
  dispatch_state text not null check (dispatch_state in (
    'prepared','send_permitted','acceptance_observed','known_not_sent',
    'definitive_rejected','unknown','finished'
  )),
  content_state text not null check (content_state in (
    'none','buffering','candidate_ready','truncated','refused','invalid','withheld'
  )),
  settlement_state text not null check (settlement_state in (
    'unstarted','reserved','estimated','pending','settled','adjusted'
  )),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  unique (workspace_id, attempt_id, event_seq),
  foreign key (workspace_id, attempt_id)
    references private.execution_attempts(workspace_id, attempt_id) on delete restrict
);
create index execution_attempt_events_attempt
  on private.execution_attempt_events(workspace_id, attempt_id, event_seq);

create table private.execution_permit_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  permit_id uuid not null,
  attempt_id uuid not null,
  state text not null check (state in ('issued','consumed','expired_unused')),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  unique (workspace_id, permit_id, state),
  foreign key (workspace_id, permit_id, attempt_id)
    references private.execution_send_permits(workspace_id, permit_id, attempt_id) on delete restrict
);
create index execution_permit_events_attempt
  on private.execution_permit_events(workspace_id, attempt_id, created_at, event_id);

create trigger execution_attempt_events_append_only before update or delete
  on private.execution_attempt_events for each row execute function private.reject_append_only_change();
create trigger execution_permit_events_append_only before update or delete
  on private.execution_permit_events for each row execute function private.reject_append_only_change();

alter table private.execution_attempts enable row level security;
alter table private.execution_send_permits enable row level security;
alter table private.execution_attempt_events enable row level security;
alter table private.execution_permit_events enable row level security;
revoke all on private.execution_attempts, private.execution_send_permits,
  private.execution_attempt_events, private.execution_permit_events
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert, update on private.execution_attempts to noitra_rpc_owner;
grant select, insert, update on private.execution_send_permits to noitra_rpc_owner;
grant select, insert on private.execution_attempt_events, private.execution_permit_events to noitra_rpc_owner;
grant select on public.route_bindings, public.route_bound_nodes to noitra_rpc_owner;

revoke all on function private.validate_execution_attempt_route_binding()
  from public, anon, authenticated, noitra_web, noitra_worker;
reset role;

