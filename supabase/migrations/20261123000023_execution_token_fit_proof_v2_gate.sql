-- Persist the V2 empirical token-fit receipt as an immutable sidecar and require
-- it before the endpoint-bound send-permit RPC delegates to permit issuance.
begin;

grant select on private.execution_node_jobs, private.execution_attempts,
  private.execution_token_fit_calibration_samples, private.execution_token_fit_calibration_policies to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.workspaces,
  public.memberships, public.route_bound_nodes, public.route_binding_invalidation_events to noitra_rpc_owner;

set local role noitra_rpc_owner;

create table private.execution_attempt_token_fit_v2 (
  workspace_id uuid not null,
  attempt_id uuid not null,
  legacy_request_proof_digest text not null check (legacy_request_proof_digest ~ '^[0-9a-f]{64}$'),
  request_proof_body jsonb not null check (jsonb_typeof(request_proof_body) = 'object'
    and octet_length(convert_to(request_proof_body::text,'UTF8')) <= 65536),
  request_proof_digest text not null check (request_proof_digest ~ '^[0-9a-f]{64}$'),
  canonical_request_proof bytea not null check (octet_length(canonical_request_proof) between 1 and 65536),
  evidence_body jsonb not null check (jsonb_typeof(evidence_body) = 'object'
    and octet_length(convert_to(evidence_body::text,'UTF8')) <= 32768),
  evidence_digest text not null check (evidence_digest ~ '^[0-9a-f]{64}$'),
  canonical_evidence_body bytea not null check (octet_length(canonical_evidence_body) between 1 and 32768),
  profile_body jsonb not null check (jsonb_typeof(profile_body) = 'object'
    and octet_length(convert_to(profile_body::text,'UTF8')) <= 8192),
  profile_digest text not null check (profile_digest ~ '^[0-9a-f]{64}$'),
  canonical_profile_body bytea not null check (octet_length(canonical_profile_body) between 1 and 8192),
  calibration_digest text not null check (calibration_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,attempt_id),
  foreign key (workspace_id,attempt_id)
    references private.execution_attempts(workspace_id,attempt_id) on delete restrict,
  check (convert_from(canonical_request_proof,'UTF8')::jsonb = request_proof_body),
  check (encode(extensions.digest(canonical_request_proof,'sha256'),'hex') = request_proof_digest),
  check (convert_from(canonical_evidence_body,'UTF8')::jsonb = evidence_body),
  check (encode(extensions.digest(canonical_evidence_body,'sha256'),'hex') = evidence_digest),
  check (convert_from(canonical_profile_body,'UTF8')::jsonb = profile_body),
  check (encode(extensions.digest(canonical_profile_body,'sha256'),'hex') = profile_digest),
  check (request_proof_body->>'schemaVersion' = '2'
    and request_proof_body->>'tokenFitEvidenceDigest' = evidence_digest
    and request_proof_body->>'tokenCounterProfileDigest' = profile_digest
    and request_proof_body->>'calibrationDigest' = calibration_digest
    and evidence_body->>'schemaVersion' = '2'
    and evidence_body->>'assurance' = 'empirical_margin_not_guarantee'
    and evidence_body->>'calibrationDigest' = calibration_digest
    and evidence_body->>'profileDigest' = profile_digest
    and convert_from(canonical_profile_body,'UTF8')::jsonb = profile_body)
);
create trigger execution_attempt_token_fit_v2_append_only
  before update or delete on private.execution_attempt_token_fit_v2
  for each row execute function private.reject_append_only_change();
alter table private.execution_attempt_token_fit_v2 enable row level security;
revoke all on private.execution_attempt_token_fit_v2
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert on private.execution_attempt_token_fit_v2 to noitra_rpc_owner;

create function private.record_execution_attempt_token_fit_v2(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_legacy_request_proof_digest text,
  p_request_proof_body jsonb,
  p_request_proof_digest text,
  p_canonical_request_proof bytea,
  p_evidence_body jsonb,
  p_evidence_digest text,
  p_canonical_evidence_body bytea,
  p_profile_body jsonb,
  p_profile_digest text,
  p_canonical_profile_body bytea,
  p_calibration_body jsonb,
  p_canonical_calibration_body bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_existing private.execution_attempt_token_fit_v2%rowtype;
  v_proof jsonb := p_request_proof_body;
  v_evidence jsonb := p_evidence_body;
  v_profile jsonb := p_profile_body;
  v_ids jsonb;
  v_expected_ids jsonb;
  v_expected_calibration jsonb;
  v_sample_count integer;
  v_max_error numeric;
  v_max_error_ppm numeric;
  v_margin numeric;
  v_expected_upper numeric;
  v_newest_observation timestamptz;
  v_oldest_observation timestamptz;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_legacy_request_proof_digest is null or p_legacy_request_proof_digest !~ '^[0-9a-f]{64}$'
     or v_proof is null or jsonb_typeof(v_proof) is distinct from 'object'
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_request_proof is null or octet_length(p_canonical_request_proof) not between 1 and 65536
     or convert_from(p_canonical_request_proof,'UTF8')::jsonb is distinct from v_proof
     or encode(extensions.digest(p_canonical_request_proof,'sha256'),'hex') is distinct from p_request_proof_digest
     or v_evidence is null or jsonb_typeof(v_evidence) is distinct from 'object'
     or p_evidence_digest is null or p_evidence_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_evidence_body is null or octet_length(p_canonical_evidence_body) not between 1 and 32768
     or convert_from(p_canonical_evidence_body,'UTF8')::jsonb is distinct from v_evidence
     or encode(extensions.digest(p_canonical_evidence_body,'sha256'),'hex') is distinct from p_evidence_digest
     or v_profile is null or jsonb_typeof(v_profile) is distinct from 'object'
     or p_profile_digest is null or p_profile_digest !~ '^[0-9a-f]{64}$'
     or p_canonical_profile_body is null or octet_length(p_canonical_profile_body) not between 1 and 8192
     or convert_from(p_canonical_profile_body,'UTF8')::jsonb is distinct from v_profile
     or encode(extensions.digest(p_canonical_profile_body,'sha256'),'hex') is distinct from p_profile_digest
     or p_calibration_body is null or jsonb_typeof(p_calibration_body) is distinct from 'object'
     or p_canonical_calibration_body is null or octet_length(p_canonical_calibration_body) not between 1 and 5242880
     or convert_from(p_canonical_calibration_body,'UTF8')::jsonb is distinct from p_calibration_body
     or encode(extensions.digest(p_canonical_calibration_body,'sha256'),'hex') is distinct from v_evidence->>'calibrationDigest' then
    raise exception 'INVALID_EXECUTION_TOKEN_FIT_V2_RECORD' using errcode = 'P0001';
  end if;
  if v_proof->>'schemaVersion' is distinct from '2'
     or v_proof ?& array['schemaVersion','workspaceId','runId','laneId','attemptId','nodeId','bindingGeneration',
       'attemptOrdinal','adapterRevision','routeRevision','providerId','modelIdentityId','requestedModelId',
       'operation','dataPolicyDigest','dataClassificationDigest','requiredDataClasses','endpointConfigDigest',
       'deploymentRevisionId','routeBindingDigest','credentialSourceKind','credentialEpoch','requestPayloadDigest',
       'requestPayloadBytes','maxRequestPayloadBytes','localInputTokenEstimate','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','tokenCounterProfileDigest','calibrationPolicyDigest',
       'calibrationDigest','tokenFitEvidenceDigest','outputSchemaDigest','outputSchemaValidatorRevision',
       'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc'] is not true
     or v_proof - array['schemaVersion','workspaceId','runId','laneId','attemptId','nodeId','bindingGeneration',
       'attemptOrdinal','adapterRevision','routeRevision','providerId','modelIdentityId','requestedModelId',
       'operation','dataPolicyDigest','dataClassificationDigest','requiredDataClasses','endpointConfigDigest',
       'deploymentRevisionId','routeBindingDigest','credentialSourceKind','credentialEpoch','requestPayloadDigest',
       'requestPayloadBytes','maxRequestPayloadBytes','localInputTokenEstimate','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','tokenCounterProfileDigest','calibrationPolicyDigest',
       'calibrationDigest','tokenFitEvidenceDigest','outputSchemaDigest','outputSchemaValidatorRevision',
       'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc']::text[] <> '{}'::jsonb
     or v_evidence->>'schemaVersion' is distinct from '2'
     or v_evidence ?& array['schemaVersion','assurance','requestPayloadDigest','profileDigest','policyDigest','calibrationDigest',
       'modalityProfileDigest','modalityKinds','localInputTokenEstimate','maximumObservedPositiveErrorTokens',
       'maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds',
       'newestObservationAtUtc','measuredAtUtc','validUntilUtc'] is not true
     or v_evidence - array['schemaVersion','assurance','requestPayloadDigest','profileDigest','policyDigest','calibrationDigest',
       'modalityProfileDigest','modalityKinds','localInputTokenEstimate','maximumObservedPositiveErrorTokens',
       'maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens',
       'reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds',
       'newestObservationAtUtc','measuredAtUtc','validUntilUtc']::text[] <> '{}'::jsonb
     or v_evidence->>'assurance' is distinct from 'empirical_margin_not_guarantee'
     or v_proof->>'tokenFitEvidenceDigest' is distinct from p_evidence_digest
     or v_proof->>'tokenCounterProfileDigest' is distinct from p_profile_digest
     or v_proof->>'calibrationDigest' is distinct from v_evidence->>'calibrationDigest'
     or v_proof->>'calibrationPolicyDigest' is distinct from v_evidence->>'policyDigest'
     or v_evidence->>'profileDigest' is distinct from p_profile_digest
     or v_evidence->>'requestPayloadDigest' is distinct from v_proof->>'requestPayloadDigest'
     or v_evidence->>'localInputTokenEstimate' is distinct from v_proof->>'localInputTokenEstimate'
     or v_evidence->>'inputTokenUpperBound' is distinct from v_proof->>'inputTokenUpperBound'
     or v_evidence->>'maxInputTokens' is distinct from v_proof->>'maxInputTokens'
     or v_evidence->>'reservedOutputTokens' is distinct from v_proof->>'reservedOutputTokens'
     or v_evidence->>'maxOutputTokens' is distinct from v_proof->>'maxOutputTokens'
     or v_evidence->>'contextWindowTokens' is distinct from v_proof->>'contextWindowTokens'
     or v_profile->>'schemaVersion' is distinct from '1'
     or v_profile ?& array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface','routeRevision',
       'adapterRevision','serializerRevision','tokenizerRevision','modalityKinds','modalityProfileDigest'] is not true
     or v_profile - array['schemaVersion','providerId','requestedModelId','modelRevision','apiSurface','routeRevision',
       'adapterRevision','serializerRevision','tokenizerRevision','modalityKinds','modalityProfileDigest']::text[] <> '{}'::jsonb
     or v_profile->>'providerId' is distinct from v_proof->>'providerId'
     or v_profile->>'requestedModelId' is distinct from v_proof->>'requestedModelId'
     or v_profile->>'modelRevision' is distinct from v_proof->>'deploymentRevisionId'
     or v_profile->>'routeRevision' is distinct from v_proof->>'routeRevision'
     or v_profile->>'adapterRevision' is distinct from v_proof->>'adapterRevision'
     or v_profile->>'serializerRevision' is distinct from 'noitra-provider-request-json-c14n-v1'
     or v_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or v_profile->>'modalityProfileDigest' is distinct from encode(extensions.digest(
       convert_to('{"modalityKinds":["text"],"schemaVersion":1}','UTF8'),'sha256'),'hex')
     or v_profile->>'modalityProfileDigest' is distinct from v_evidence->>'modalityProfileDigest'
     or v_profile->'modalityKinds' is distinct from v_evidence->'modalityKinds'
     or v_profile->>'apiSurface' is null
     or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','anthropic_messages_sse_v1')
     or (v_profile->>'apiSurface' = 'openai_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openai.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' not like 'tiktoken-1.0.22:%:model_mapped_tiktoken'))
     or (v_profile->>'apiSurface' = 'anthropic_messages_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.anthropic.messages-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or v_evidence->>'sampleCount' is null or v_evidence->>'sampleCount' !~ '^(8|[1-9][0-9]{1,4})$'
     or (v_evidence->>'sampleCount')::integer > 20000
     or jsonb_typeof(v_evidence->'localInputTokenEstimate') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maximumObservedPositiveErrorTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maximumObservedPositiveErrorPpm') is distinct from 'number'
     or jsonb_typeof(v_evidence->'appliedSafetyMarginTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'inputTokenUpperBound') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maxInputTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'reservedOutputTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'maxOutputTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'contextWindowTokens') is distinct from 'number'
     or jsonb_typeof(v_evidence->'newestObservationAtUtc') is distinct from 'string'
     or jsonb_typeof(v_evidence->'measuredAtUtc') is distinct from 'string'
     or jsonb_typeof(v_evidence->'validUntilUtc') is distinct from 'string'
     or (v_evidence->>'localInputTokenEstimate') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maximumObservedPositiveErrorTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maximumObservedPositiveErrorPpm') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'appliedSafetyMarginTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'inputTokenUpperBound') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maxInputTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'reservedOutputTokens') !~ '^(0|[1-9][0-9]{0,9})$'
     or (v_evidence->>'maxOutputTokens') !~ '^[1-9][0-9]{0,9}$'
     or (v_evidence->>'contextWindowTokens') !~ '^[1-9][0-9]{0,9}$'
     or jsonb_typeof(v_evidence->'contributingObservationIds') is distinct from 'array'
     or jsonb_array_length(v_evidence->'contributingObservationIds') <> (v_evidence->>'sampleCount')::integer
     or p_calibration_body->>'schemaVersion' is distinct from '1'
     or p_calibration_body->>'assurance' is distinct from 'empirical_margin_not_guarantee'
     or p_calibration_body->>'profileDigest' is distinct from p_profile_digest
     or p_calibration_body->>'policyDigest' is distinct from v_evidence->>'policyDigest'
     or jsonb_typeof(p_calibration_body->'observations') is distinct from 'array'
     or jsonb_array_length(p_calibration_body->'observations') <> (v_evidence->>'sampleCount')::integer then
    raise exception 'EXECUTION_TOKEN_FIT_V2_BINDING_MISMATCH' using errcode = '23514';
  end if;

  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_V2_LEASE_LOST' using errcode = 'P0001';
  end if;
  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id or v_attempt.stage_generation <> v_job.stage_generation
     or v_attempt.node_id <> v_job.node_id or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'prepared' or v_attempt.finished_at is not null
     or v_attempt.request_proof_digest <> p_legacy_request_proof_digest
     or v_attempt.request_proof_body->>'requestPayloadDigest' is distinct from v_proof->>'requestPayloadDigest'
     or v_attempt.request_proof_body->>'workspaceId' is distinct from v_proof->>'workspaceId'
     or v_attempt.request_proof_body->>'runId' is distinct from v_proof->>'runId'
     or v_attempt.request_proof_body->>'laneId' is distinct from v_proof->>'laneId'
     or v_attempt.request_proof_body->>'attemptId' is distinct from v_proof->>'attemptId'
     or v_attempt.request_proof_body->>'nodeId' is distinct from v_proof->>'nodeId'
     or v_attempt.request_proof_body->>'bindingGeneration' is distinct from v_proof->>'bindingGeneration'
     or v_attempt.request_proof_body->>'attemptOrdinal' is distinct from v_proof->>'attemptOrdinal'
     or v_attempt.request_proof_body->>'adapterRevision' is distinct from v_proof->>'adapterRevision'
     or v_attempt.request_proof_body->>'providerId' is distinct from v_proof->>'providerId'
     or v_attempt.request_proof_body->>'modelIdentityId' is distinct from v_proof->>'modelIdentityId'
     or v_attempt.request_proof_body->>'requestedModelId' is distinct from v_proof->>'requestedModelId'
     or v_attempt.request_proof_body->>'operation' is distinct from v_proof->>'operation'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_proof->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataClassificationDigest' is distinct from v_proof->>'dataClassificationDigest'
     or v_attempt.request_proof_body->'requiredDataClasses' is distinct from v_proof->'requiredDataClasses'
     or v_attempt.request_proof_body->>'endpointConfigDigest' is distinct from v_proof->>'endpointConfigDigest'
     or v_attempt.request_proof_body->>'deploymentRevisionId' is distinct from v_proof->>'deploymentRevisionId'
     or v_attempt.request_proof_body->>'routeBindingDigest' is distinct from v_proof->>'routeBindingDigest'
     or v_attempt.request_proof_body->>'credentialSourceKind' is distinct from v_proof->>'credentialSourceKind'
     or v_attempt.request_proof_body->>'credentialEpoch' is distinct from v_proof->>'credentialEpoch'
     or v_attempt.request_proof_body->>'requestPayloadBytes' is distinct from v_proof->>'requestPayloadBytes'
     or v_attempt.request_proof_body->>'maxRequestPayloadBytes' is distinct from v_proof->>'maxRequestPayloadBytes'
     or v_attempt.request_proof_body->>'maxInputTokens' is distinct from v_proof->>'maxInputTokens'
     or v_attempt.request_proof_body->>'reservedOutputTokens' is distinct from v_proof->>'reservedOutputTokens'
     or v_attempt.request_proof_body->>'maxOutputTokens' is distinct from v_proof->>'maxOutputTokens'
     or v_attempt.request_proof_body->>'contextWindowTokens' is distinct from v_proof->>'contextWindowTokens'
     or v_attempt.request_proof_body->>'outputSchemaDigest' is distinct from v_proof->>'outputSchemaDigest'
     or v_attempt.request_proof_body->>'outputSchemaValidatorRevision' is distinct from v_proof->>'outputSchemaValidatorRevision'
     or v_attempt.request_proof_body->>'allowedOutputBytes' is distinct from v_proof->>'allowedOutputBytes'
     or v_attempt.request_proof_body->>'allowedOutputTokens' is distinct from v_proof->>'allowedOutputTokens'
     or v_attempt.request_proof_body->>'deadlineUtc' is distinct from v_proof->>'deadlineUtc'
     or (v_proof->>'inputTokenUpperBound')::numeric > (v_attempt.request_proof_body->>'maxInputTokens')::numeric
     or (v_proof->>'inputTokenUpperBound')::numeric + (v_proof->>'reservedOutputTokens')::numeric
          > (v_proof->>'contextWindowTokens')::numeric
     or v_proof->>'createdAtUtc' is null or (v_proof->>'createdAtUtc')::timestamptz > v_now
     or (v_proof->>'deadlineUtc')::timestamptz <= v_now then
    raise exception 'EXECUTION_TOKEN_FIT_V2_ATTEMPT_MISMATCH' using errcode = '23514';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_TOKEN_FIT_V2_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id;
  if not found or v_node.execution_kind <> 'model'
     or v_node.route_revision is distinct from v_proof->>'routeRevision'
     or v_node.bound_node->>'adapterRevision' is distinct from v_proof->>'adapterRevision'
     or v_node.deployment_revision_id::text is distinct from v_proof->>'deploymentRevisionId'
     or v_node.bound_node->>'operation' is distinct from v_proof->>'operation' then
    raise exception 'EXECUTION_TOKEN_FIT_V2_ROUTE_MISMATCH' using errcode = '23514';
  end if;

  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or v_policy.policy_digest is distinct from v_evidence->>'policyDigest'
     or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= v_now
     or (v_evidence->>'validUntilUtc')::timestamptz <= v_now
     or (v_evidence->>'validUntilUtc')::timestamptz > (v_policy.policy_body->>'validUntilUtc')::timestamptz
     or (v_evidence->>'measuredAtUtc')::timestamptz is distinct from (v_proof->>'createdAtUtc')::timestamptz
     or (v_evidence->>'newestObservationAtUtc')::timestamptz > (v_evidence->>'measuredAtUtc')::timestamptz
     or (v_evidence->>'sampleCount')::integer < (v_policy.policy_body->>'minimumSampleCount')::integer then
    raise exception 'EXECUTION_TOKEN_FIT_V2_POLICY_STALE' using errcode = '23514';
  end if;

  v_ids := v_evidence->'contributingObservationIds';
  if exists (select 1 from (
      select x.value #>> '{}' as observation_id,
        lag(x.value #>> '{}') over (order by x.ordinality) as prior_id
      from jsonb_array_elements(v_ids) with ordinality x(value,ordinality)
    ) ids where observation_id is null or observation_id !~ '^[0-9a-f-]{36}$'
      or prior_id is not null and prior_id collate "C" >= observation_id collate "C") then
    raise exception 'EXECUTION_TOKEN_FIT_V2_SAMPLE_IDS_INVALID' using errcode = '23514';
  end if;

  with ranked_source as (
    select s.observation_id,s.observation_canonical_body,
      row_number() over (order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc) as sample_rank,
      sum(octet_length(s.observation_canonical_body)) over (
        order by (s.observation_body->>'observedAtUtc')::timestamptz desc,s.observation_id desc
      ) as cumulative_bytes
    from private.execution_token_fit_calibration_samples s
    where s.workspace_id = p_workspace_id and s.profile_digest = p_profile_digest
      and s.created_at <= (v_proof->>'createdAtUtc')::timestamptz
      and s.created_at >= (v_proof->>'createdAtUtc')::timestamptz - make_interval(secs =>
        ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
      and (s.observation_body->>'observedAtUtc')::timestamptz <= (v_proof->>'createdAtUtc')::timestamptz
      and (s.observation_body->>'observedAtUtc')::timestamptz > (v_proof->>'createdAtUtc')::timestamptz
        - make_interval(secs => ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
  ), bounded_source as (
    select observation_id from ranked_source where sample_rank <= 20000 and cumulative_bytes <= 5242880
  )
  select coalesce(jsonb_agg(to_jsonb(observation_id) order by observation_id),'[]'::jsonb)
    into v_expected_ids from bounded_source;
  with selected as (
    select s.observation_id,s.observation_body,
      greatest((s.observation_body->>'providerReportedInputTokens')::numeric
        - (s.observation_body->>'localInputTokenEstimate')::numeric,0) as positive_error,
      ceil(greatest((s.observation_body->>'providerReportedInputTokens')::numeric
        - (s.observation_body->>'localInputTokenEstimate')::numeric,0) * 1000000
        / greatest((s.observation_body->>'localInputTokenEstimate')::numeric,1)) as error_ppm
    from private.execution_token_fit_calibration_samples s
    where s.workspace_id = p_workspace_id and s.profile_digest = p_profile_digest
      and s.observation_id in (select x.value #>> '{}' from jsonb_array_elements(v_ids) x(value))
      and (s.observation_body->>'observedAtUtc')::timestamptz <= (v_proof->>'createdAtUtc')::timestamptz
      and (s.observation_body->>'observedAtUtc')::timestamptz >
        (v_proof->>'createdAtUtc')::timestamptz - make_interval(secs =>
          ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)
  )
  select count(*)::integer,coalesce(max(positive_error),0),coalesce(max(error_ppm),0),
    max((observation_body->>'observedAtUtc')::timestamptz),
    min((observation_body->>'observedAtUtc')::timestamptz),
    coalesce(jsonb_agg(jsonb_build_object('observationId',observation_id,
      'attemptId',observation_body->>'attemptId','requestPayloadDigest',observation_body->>'requestPayloadDigest',
      'sourceDigest',observation_body->>'sourceDigest','providerReportedInputTokens',(observation_body->>'providerReportedInputTokens')::integer,
      'localInputTokenEstimate',(observation_body->>'localInputTokenEstimate')::integer,'observedAtUtc',observation_body->>'observedAtUtc')
      order by observation_id),'[]'::jsonb)
    into v_sample_count,v_max_error,v_max_error_ppm,v_newest_observation,v_oldest_observation,v_expected_calibration
  from selected;
  v_expected_calibration := jsonb_build_object('schemaVersion',1,'assurance','empirical_margin_not_guarantee',
    'profileDigest',p_profile_digest,'policyDigest',v_policy.policy_digest,'observations',v_expected_calibration);
  if v_sample_count <> (v_evidence->>'sampleCount')::integer
     or v_sample_count < (v_policy.policy_body->>'minimumSampleCount')::integer
     or v_ids is distinct from v_expected_ids
     or p_calibration_body is distinct from v_expected_calibration
     or (v_evidence->>'maximumObservedPositiveErrorTokens')::numeric <> v_max_error
     or (v_evidence->>'maximumObservedPositiveErrorPpm')::numeric <> v_max_error_ppm
     or (v_evidence->>'newestObservationAtUtc')::timestamptz is distinct from v_newest_observation
     or (v_evidence->>'validUntilUtc')::timestamptz is distinct from least(
       (v_policy.policy_body->>'validUntilUtc')::timestamptz,
       v_oldest_observation + make_interval(secs =>
         ((v_policy.policy_body->>'maximumObservationAgeMs')::numeric / 1000)::double precision)) then
    raise exception 'EXECUTION_TOKEN_FIT_V2_SAMPLE_SET_MISMATCH' using errcode = '23514';
  end if;
  v_margin := (v_policy.policy_body->>'safetyMarginTokens')::numeric
    + ceil((v_evidence->>'localInputTokenEstimate')::numeric
      * (v_policy.policy_body->>'safetyMarginPpm')::numeric / 1000000);
  v_expected_upper := (v_evidence->>'localInputTokenEstimate')::numeric
    + greatest(v_max_error,ceil((v_evidence->>'localInputTokenEstimate')::numeric * v_max_error_ppm / 1000000))
    + v_margin;
  if (v_evidence->>'appliedSafetyMarginTokens')::numeric <> v_margin
     or (v_evidence->>'inputTokenUpperBound')::numeric <> v_expected_upper
     or v_expected_upper > 2147483647
     or v_expected_upper > (v_proof->>'maxInputTokens')::numeric
     or v_expected_upper + (v_proof->>'reservedOutputTokens')::numeric > (v_proof->>'contextWindowTokens')::numeric then
    raise exception 'EXECUTION_TOKEN_FIT_V2_CONTEXT_UNCERTAIN' using errcode = '23514';
  end if;

  select * into v_existing from private.execution_attempt_token_fit_v2 x
   where x.workspace_id = p_workspace_id and x.attempt_id = p_attempt_id;
  if found then
    if v_existing.legacy_request_proof_digest = p_legacy_request_proof_digest
       and v_existing.request_proof_digest = p_request_proof_digest
       and v_existing.evidence_digest = p_evidence_digest and v_existing.profile_digest = p_profile_digest
       and v_existing.calibration_digest = v_evidence->>'calibrationDigest'
       and v_existing.request_proof_body = v_proof and v_existing.evidence_body = v_evidence and v_existing.profile_body = v_profile then
      return jsonb_build_object('schemaVersion',2,'attemptId',p_attempt_id,'requestProofDigest',p_request_proof_digest,
        'evidenceDigest',p_evidence_digest,'profileDigest',p_profile_digest,'replayed',true);
    end if;
    raise exception 'EXECUTION_TOKEN_FIT_V2_CONFLICT' using errcode = '23514';
  end if;
  insert into private.execution_attempt_token_fit_v2(workspace_id,attempt_id,legacy_request_proof_digest,
    request_proof_body,request_proof_digest,canonical_request_proof,evidence_body,evidence_digest,
    canonical_evidence_body,profile_body,profile_digest,canonical_profile_body,calibration_digest)
  values (p_workspace_id,p_attempt_id,p_legacy_request_proof_digest,v_proof,p_request_proof_digest,
    p_canonical_request_proof,v_evidence,p_evidence_digest,p_canonical_evidence_body,v_profile,p_profile_digest,
    p_canonical_profile_body,v_evidence->>'calibrationDigest');
  return jsonb_build_object('schemaVersion',2,'attemptId',p_attempt_id,'requestProofDigest',p_request_proof_digest,
    'evidenceDigest',p_evidence_digest,'profileDigest',p_profile_digest,'replayed',false);
end
$$;

create or replace function private.issue_execution_send_permit_with_endpoint(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_lease_fence bigint,
  p_attempt_id uuid,p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_endpoint jsonb;
  v_legacy_proof jsonb;
  v_fit private.execution_attempt_token_fit_v2%rowtype;
  v_policy private.execution_token_fit_calibration_policies%rowtype;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  v_endpoint := private.read_execution_provider_endpoint_source(p_worker,p_workspace_id,p_execution_job_id,p_lease_fence);
  select a.request_proof_body into v_legacy_proof from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.worker_id = p_worker and a.lease_fence = p_lease_fence
     and a.request_proof_digest = p_request_proof_digest and a.dispatch_state = 'prepared'
     and a.settlement_state = 'unstarted';
  select * into v_fit from private.execution_attempt_token_fit_v2 f
   where f.workspace_id = p_workspace_id and f.attempt_id = p_attempt_id
     and f.legacy_request_proof_digest = p_request_proof_digest;
  if v_legacy_proof is null or not found or v_endpoint is null then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  if v_fit.request_proof_body->>'workspaceId' is distinct from p_workspace_id::text
     or v_fit.request_proof_body->>'attemptId' is distinct from p_attempt_id::text
     or v_fit.request_proof_body->>'requestPayloadDigest' is distinct from v_legacy_proof->>'requestPayloadDigest'
     or v_fit.request_proof_body->>'routeBindingDigest' is distinct from v_legacy_proof->>'routeBindingDigest'
     or v_fit.request_proof_body->>'tokenFitEvidenceDigest' is distinct from v_fit.evidence_digest
     or v_fit.request_proof_body->>'tokenCounterProfileDigest' is distinct from v_fit.profile_digest
     or v_fit.request_proof_body->>'calibrationDigest' is distinct from v_fit.calibration_digest
     or (v_fit.evidence_body->>'validUntilUtc')::timestamptz <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = v_fit.profile_digest
   order by p.created_at desc,p.policy_revision_id desc limit 1;
  if not found or v_policy.policy_digest is distinct from v_fit.evidence_body->>'policyDigest'
     or (v_policy.policy_body->>'validUntilUtc')::timestamptz <= clock_timestamp()
     or v_endpoint->>'workerId' is distinct from p_worker::text
     or v_endpoint->>'workspaceId' is distinct from p_workspace_id::text
     or v_endpoint->>'executionJobId' is distinct from p_execution_job_id::text
     or v_endpoint->>'leaseFence' is distinct from p_lease_fence::text
     or v_endpoint->>'nodeId' is distinct from v_fit.request_proof_body->>'nodeId'
     or v_endpoint->>'runId' is distinct from v_fit.request_proof_body->>'runId'
     or v_endpoint->>'laneId' is distinct from v_fit.request_proof_body->>'laneId'
     or v_endpoint->>'routeBindingDigest' is distinct from v_fit.request_proof_body->>'routeBindingDigest'
     or v_endpoint#>>'{registryConfig,configDigest}' is distinct from v_fit.request_proof_body->>'endpointConfigDigest'
     or v_endpoint#>>'{registryConfig,providerId}' is distinct from v_fit.request_proof_body->>'providerId'
     or v_endpoint->>'deploymentRevisionId' is distinct from v_fit.request_proof_body->>'deploymentRevisionId'
     or not ((v_fit.request_proof_body->>'adapterRevision' = 'noitra.openai.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'openai_chat_completions_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.anthropic.messages-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'anthropic_messages_sse_v1')) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  return private.issue_execution_send_permit(
    p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id,p_request_proof_digest);
end
$$;

alter function private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)
  owner to noitra_rpc_owner;
alter function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  owner to noitra_rpc_owner;
revoke all on function private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)
  to noitra_worker;
revoke all on function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  to noitra_worker;

reset role;
commit;
