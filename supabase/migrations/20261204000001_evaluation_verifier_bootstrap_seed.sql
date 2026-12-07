-- Build the first persisted evaluation only from a settled, route-bound candidate.
-- The seed is always incomplete and has no receipts; it cannot authorize publication.
begin;

grant select on public.route_bindings, public.route_decisions, public.route_binding_invalidation_events to noitra_rpc_owner;
grant select on private.execution_attempts, private.plan_decisions, private.plan_candidates,
  private.evaluation_verifier_revisions to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_evaluation_verifier_bootstrap_source_v1(
  p_workspace_id uuid, p_attempt_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_attempt private.execution_attempts%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_plan_candidate private.plan_candidates%rowtype;
  v_plan jsonb;
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_workspace_id is null or p_attempt_id is null then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_SOURCE_DENIED' using errcode = '42501';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id=p_workspace_id and a.attempt_id=p_attempt_id for share;
  if not found or v_attempt.dispatch_state <> 'finished' or v_attempt.content_state <> 'candidate_ready'
     or v_attempt.settlement_state not in ('settled','adjusted')
     or v_attempt.candidate_manifest is null or v_attempt.candidate_digest is null then
    raise exception 'EVALUATION_CANDIDATE_NOT_SETTLED' using errcode = 'P0001';
  end if;

  select * into v_binding from public.route_bindings b
   where b.workspace_id=p_workspace_id and b.route_binding_id=v_attempt.route_binding_id
     and b.run_id=v_attempt.run_id and b.lane_id=v_attempt.lane_id
     and b.stage_generation=v_attempt.stage_generation for share;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or exists (select 1 from public.route_binding_invalidation_events i
       where i.workspace_id=p_workspace_id and i.route_binding_id=v_binding.route_binding_id
         and i.run_id=v_attempt.run_id and i.lane_id=v_attempt.lane_id
         and i.stage_generation=v_attempt.stage_generation) then
    raise exception 'EVALUATION_ROUTE_BINDING_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_decision from public.route_decisions d
   where d.workspace_id=p_workspace_id and d.route_decision_id=v_binding.route_decision_id
     and d.run_id=v_attempt.run_id and d.lane_id=v_attempt.lane_id
     and d.stage_generation=v_attempt.stage_generation and d.decision_kind='search'
     and d.status in ('selected','selected_approximate') for share;
  if not found or v_decision.route_decision_digest <> v_binding.route_decision_digest
     or v_decision.plan_digest is distinct from v_binding.binding_body->>'planDigest'
     or v_decision.plan_candidate_id is null or v_decision.plan_decision_id is null then
    raise exception 'EVALUATION_ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select pc.* into v_plan_candidate from private.plan_candidates pc
   join private.plan_decisions pd on pd.workspace_id=pc.workspace_id
     and pd.decision_id=pc.decision_id and pd.run_id=v_attempt.run_id
     and pd.lane_id=v_attempt.lane_id and pd.stage_generation=v_attempt.stage_generation
     and pd.is_winner and pd.status in ('prepared','partial')
   where pc.workspace_id=p_workspace_id and pc.decision_id=v_decision.plan_decision_id
     and pc.candidate_id=v_decision.plan_candidate_id for share of pc,pd;
  if not found then raise exception 'EVALUATION_PLAN_CANDIDATE_UNAVAILABLE' using errcode = 'P0001'; end if;

  v_plan := v_decision.decision_input->'plan';
  if jsonb_typeof(v_plan) is distinct from 'object'
     or v_plan->>'digest' is distinct from v_plan_candidate.candidate_digest
     or v_plan->'body' is distinct from v_plan_candidate.candidate_body
     or v_plan->'resourceUpperBound' is distinct from v_plan_candidate.resource_upper_bound
     or v_plan_candidate.candidate_digest is distinct from v_decision.plan_digest
     or v_plan_candidate.candidate_body->>'lane' <> 'noitra'
     or v_plan_candidate.candidate_body->'evaluationProfile' is null
     or jsonb_array_length(v_plan_candidate.candidate_body->'finalPorts') <> 1
     or v_plan_candidate.candidate_body->'finalPorts'->0->>'nodeId' is distinct from v_attempt.node_id
     or not exists (select 1 from jsonb_array_elements(v_plan_candidate.candidate_body->'nodes') n(value)
       where n.value->>'id'=v_attempt.node_id and n.value->>'kind'='generate') then
    raise exception 'EVALUATION_PLAN_SUBJECT_MISMATCH' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'schemaVersion',1,'workspaceId',p_workspace_id,'attemptId',v_attempt.attempt_id,
    'runId',v_attempt.run_id,'laneId',v_attempt.lane_id,'stageGeneration',v_attempt.stage_generation,
    'attemptStatus',jsonb_build_object('schemaVersion',1,'attemptId',v_attempt.attempt_id,
      'dispatch',v_attempt.dispatch_state,'content',v_attempt.content_state,'settlement',v_attempt.settlement_state),
    'requestProof',v_attempt.request_proof_body || jsonb_build_object('digest',v_attempt.request_proof_digest),
    'candidateManifest',v_attempt.candidate_manifest,
    'routeBindingId',v_binding.route_binding_id,'routeBindingDigest',v_binding.binding_digest,
    'routeDecisionId',v_decision.route_decision_id,'routeDecisionDigest',v_decision.route_decision_digest,
    'planCandidate',jsonb_build_object('schemaVersion',1,'digest',v_plan_candidate.candidate_digest,
      'body',v_plan_candidate.candidate_body,'resourceUpperBound',v_plan_candidate.resource_upper_bound)
  );
end
$$;

create function private.bootstrap_evaluation_verifier_job_v1(
  p_workspace_id uuid, p_attempt_id uuid,
  p_candidate_handoff jsonb, p_canonical_handoff bytea,
  p_input jsonb, p_canonical_input bytea, p_input_digest text,
  p_result jsonb, p_canonical_result bytea, p_canonical_result_body bytea, p_result_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_source jsonb;
  v_proof jsonb;
  v_manifest jsonb;
  v_plan jsonb;
  v_policy jsonb;
  v_policy_body jsonb;
  v_definition jsonb;
  v_pin jsonb;
  v_gate jsonb;
  v_gate_result jsonb;
  v_seed_ack jsonb;
  v_job_ack jsonb;
  v_gate_count integer := 0;
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_workspace_id is null or p_attempt_id is null
     or p_candidate_handoff is null or p_canonical_handoff is null
     or p_input is null or p_canonical_input is null or p_result is null
     or p_canonical_result is null or p_canonical_result_body is null
     or jsonb_typeof(p_candidate_handoff) is distinct from 'object'
     or jsonb_typeof(p_input) is distinct from 'object'
     or jsonb_typeof(p_input->'gates') is distinct from 'array'
     or jsonb_typeof(p_input->'receipts') is distinct from 'array'
     or jsonb_typeof(p_result) is distinct from 'object'
     or jsonb_typeof(p_result->'gateResults') is distinct from 'array'
     or jsonb_typeof(p_result->'reasons') is distinct from 'array'
     or p_input_digest is null or p_input_digest !~ '^[0-9a-f]{64}$'
     or p_result_digest is null or p_result_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_DENIED' using errcode = '42501';
  end if;

  -- This reader locks the settled attempt and its current route/plan authority. Re-read
  -- inside the persistence transaction so a stale caller projection cannot seed a job.
  v_source := private.read_evaluation_verifier_bootstrap_source_v1(p_workspace_id,p_attempt_id);
  v_proof := v_source->'requestProof';
  v_manifest := v_source->'candidateManifest';
  v_plan := v_source->'planCandidate';

  if convert_from(p_canonical_handoff,'UTF8')::jsonb is distinct from p_candidate_handoff - 'digest'
     or encode(extensions.digest(p_canonical_handoff,'sha256'),'hex') is distinct from p_candidate_handoff->>'digest'
     or (p_candidate_handoff - 'digest') is distinct from jsonb_build_object(
       'schemaVersion',1,'status','ready_for_evaluation','interpretation','candidate_integrity_only',
       'runId',v_source->'runId','laneId',v_source->'laneId','attemptId',v_source->'attemptId',
       'providerId',v_proof->'providerId','modelIdentityId',v_proof->'modelIdentityId',
       'deploymentRevisionId',v_proof->'deploymentRevisionId','adapterRevision',v_proof->'adapterRevision',
       'endpointConfigDigest',v_proof->'endpointConfigDigest','requestedModelId',v_proof->'requestedModelId',
       'observedModels',v_manifest->'body'->'observedModels','finish',v_manifest->'body'->'finish',
       'candidateManifestDigest',v_manifest->>'digest','requestProofDigest',v_proof->>'digest',
       'contentSha256',v_manifest->'body'->'contentSha256','byteLength',v_manifest->'body'->'byteLength',
       'declaredMediaType',v_manifest->'body'->'declaredMediaType',
       'schemaValidation',v_manifest->'body'->'schemaValidation',
       'settlement',v_source->'attemptStatus'->'settlement') then
    raise exception 'EVALUATION_CANDIDATE_HANDOFF_MISMATCH' using errcode = '23514';
  end if;

  if convert_from(p_canonical_input,'UTF8')::jsonb is distinct from p_input
     or encode(extensions.digest(p_canonical_input,'sha256'),'hex') is distinct from p_input_digest
     or p_input->>'runId' is distinct from v_source->>'runId'
     or p_input->>'laneId' is distinct from v_source->>'laneId'
     or p_input->>'stageGeneration' is distinct from v_source->>'stageGeneration'
     or p_input->>'candidateManifestDigest' is distinct from v_manifest->>'digest'
     or p_input->>'subjectManifestDigest' is distinct from p_candidate_handoff->>'digest'
     or p_input->>'intakeDigest' is distinct from v_plan->'body'->>'intakeDigest'
     or p_input->>'scopeDigest' is distinct from v_plan->'body'->>'scopeDigest'
     or jsonb_array_length(p_input->'receipts') <> 0 then
    raise exception 'EVALUATION_BOOTSTRAP_INPUT_MISMATCH' using errcode = '23514';
  end if;

  v_policy := private.read_evaluation_gate_policy(p_input->>'evaluationPolicyRevision',p_input->>'rubricDigest');
  v_policy_body := v_policy->'policyBody';
  if v_policy is null or v_policy->>'policyDigest' is distinct from v_plan->'body'->'evaluationProfile'->>'policyDigest'
     or p_input->>'evaluationPolicyRevision' is distinct from v_plan->'body'->'evaluationProfile'->>'evaluationPolicyRevision'
     or p_input->>'rubricDigest' is distinct from v_plan->'body'->'evaluationProfile'->>'rubricDigest'
     or jsonb_array_length(p_input->'gates') <> jsonb_array_length(v_policy_body->'definitions')
     or jsonb_array_length(v_plan->'body'->'evaluationProfile'->'gates') <> jsonb_array_length(v_policy_body->'definitions') then
    raise exception 'EVALUATION_BOOTSTRAP_POLICY_MISMATCH' using errcode = '23514';
  end if;

  for v_definition in select d.value from jsonb_array_elements(v_policy_body->'definitions') d(value) loop
    v_gate := null;
    v_pin := null;
    v_gate_result := null;
    select g.value into v_gate from jsonb_array_elements(p_input->'gates') g(value)
     where g.value->>'gateId'=v_definition->>'gateId';
    select p.value into v_pin from jsonb_array_elements(v_plan->'body'->'evaluationProfile'->'gates') p(value)
     where p.value->>'gateId'=v_definition->>'gateId';
    select r.value into v_gate_result from jsonb_array_elements(p_result->'gateResults') r(value)
     where r.value->>'gateId'=v_definition->>'gateId';
    if v_gate is null or v_pin is null or v_gate_result is null
       or v_definition->>'targetKind' <> 'artifact'
       or v_definition->>'classification' = 'conditional'
       or v_definition->'acceptancePredicate'->>'kind' not in ('exact_equality','bounded_count')
       or v_definition->>'requiredSourceScopeDigest' is distinct from p_input->>'scopeDigest'
       or not (v_definition->'eligibleVerifierIds' ? (v_pin->>'verifierId'))
       or not exists (select 1 from private.evaluation_verifier_revisions r
         where r.verifier_id=v_pin->>'verifierId' and r.verifier_revision=v_pin->>'verifierRevision')
       or v_gate->>'gateRevision' is distinct from v_definition->>'gateRevision'
       or v_gate->'obligationIds' is distinct from v_definition->'obligationIds'
       or v_gate->>'targetArtifactDigest' is distinct from v_manifest->'body'->>'contentSha256'
       or v_gate->>'verifierRevision' is distinct from v_pin->>'verifierRevision'
       or v_gate->'independencePolicyRevision' is distinct from v_definition->'independencePolicyRevision'
       or (v_definition->>'classification'='mandatory') is distinct from (v_gate->>'mandatory')::boolean
       or v_gate->>'applicability' is distinct from 'applicable'
       or v_gate->'applicabilityEvidenceDigest' is distinct from 'null'::jsonb
       or v_gate_result->>'mandatory' is distinct from v_gate->>'mandatory'
       or v_gate_result->>'verdict' is distinct from 'insufficient_evidence'
       or v_gate_result->'receiptDigest' is distinct from 'null'::jsonb
       or jsonb_array_length(v_gate_result->'reasonCodes') = 0 then
      raise exception 'EVALUATION_BOOTSTRAP_GATE_MISMATCH' using errcode = '23514';
    end if;
    v_gate_count := v_gate_count + 1;
  end loop;

  if v_gate_count <> jsonb_array_length(p_input->'gates')
     or jsonb_array_length(p_result->'gateResults') <> v_gate_count
     or convert_from(p_canonical_result,'UTF8')::jsonb is distinct from p_result
     or convert_from(p_canonical_result_body,'UTF8')::jsonb is distinct from p_result - 'digest'
     or encode(extensions.digest(p_canonical_result_body,'sha256'),'hex') is distinct from p_result->>'digest'
     or encode(extensions.digest(p_canonical_result,'sha256'),'hex') is distinct from p_result_digest
     or p_result->>'inputDigest' is distinct from p_input_digest
     or p_result->>'evaluationPolicyRevision' is distinct from p_input->>'evaluationPolicyRevision'
     or p_result->>'interpretation' is distinct from 'receipt_binding_only'
     or p_result->>'overall' is distinct from 'incomplete' then
    raise exception 'EVALUATION_BOOTSTRAP_RESULT_INVALID' using errcode = '23514';
  end if;

  v_seed_ack := private.persist_evaluation_assessment_with_attestations(
    p_workspace_id,p_input,p_canonical_input,p_input_digest,p_result,p_canonical_result,
    p_canonical_result_body,'{}'::bytea[],p_result_digest,'[]'::jsonb,'{}'::bytea[]);
  v_job_ack := private.request_evaluation_verifier_job_v1(
    p_workspace_id,p_attempt_id,(v_seed_ack->>'evaluationId')::uuid);
  return jsonb_build_object('schemaVersion',1,'seed',v_seed_ack,'job',v_job_ack);
end
$$;

alter function private.read_evaluation_verifier_bootstrap_source_v1(uuid,uuid) owner to noitra_rpc_owner;
alter function private.bootstrap_evaluation_verifier_job_v1(uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)
  owner to noitra_rpc_owner;
revoke all on function private.read_evaluation_verifier_bootstrap_source_v1(uuid,uuid),
  private.bootstrap_evaluation_verifier_job_v1(uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
grant execute on function private.read_evaluation_verifier_bootstrap_source_v1(uuid,uuid) to noitra_worker;
grant execute on function private.bootstrap_evaluation_verifier_job_v1(uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)
  to noitra_worker;
reset role;
commit;
