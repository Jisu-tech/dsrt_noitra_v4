-- Extend the verifier source with the exact settled candidate manifest and safe request proof.
begin;

grant select on public.route_bindings, public.route_decisions, public.route_binding_invalidation_events to noitra_rpc_owner;
grant select on private.execution_attempts, private.evaluation_assessment_records,
  private.plan_decisions, private.plan_candidates to noitra_rpc_owner;
set local role noitra_rpc_owner;

create or replace function private.read_evaluation_deliverable_sources_v1(
  p_workspace_id uuid,
  p_attempt_id uuid,
  p_evaluation_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_attempt private.execution_attempts%rowtype;
  v_evaluation private.evaluation_assessment_records%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_plan_candidate private.plan_candidates%rowtype;
  v_plan jsonb;
begin
  if p_workspace_id is null or p_attempt_id is null or p_evaluation_id is null then
    raise exception 'INVALID_EVALUATION_DELIVERABLE_SOURCE_REQUEST' using errcode = 'P0001';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id=p_workspace_id and a.attempt_id=p_attempt_id for share;
  if not found or v_attempt.dispatch_state <> 'finished' or v_attempt.content_state <> 'candidate_ready'
     or v_attempt.settlement_state not in ('settled','adjusted')
     or v_attempt.candidate_manifest is null or v_attempt.candidate_digest is null then
    raise exception 'EVALUATION_CANDIDATE_NOT_SETTLED' using errcode = 'P0001';
  end if;

  select * into v_evaluation from private.evaluation_assessment_records e
   where e.workspace_id=p_workspace_id and e.evaluation_id=p_evaluation_id
     and e.run_id=v_attempt.run_id and e.lane_id=v_attempt.lane_id
     and e.stage_generation=v_attempt.stage_generation
     and e.candidate_manifest_digest=v_attempt.candidate_manifest->>'digest' for share;
  if not found then
    raise exception 'EVALUATION_SUBJECT_MISMATCH' using errcode = 'P0001';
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
  if not found then
    raise exception 'EVALUATION_PLAN_CANDIDATE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_plan := v_decision.decision_input->'plan';
  if jsonb_typeof(v_plan) is distinct from 'object'
     or v_plan->>'digest' is distinct from v_plan_candidate.candidate_digest
     or v_plan->'body' is distinct from v_plan_candidate.candidate_body
     or v_plan->'resourceUpperBound' is distinct from v_plan_candidate.resource_upper_bound
     or v_plan_candidate.candidate_digest is distinct from v_decision.plan_digest
     or v_evaluation.intake_digest is distinct from (v_plan_candidate.candidate_body->>'intakeDigest')
     or v_evaluation.scope_digest is distinct from (v_plan_candidate.candidate_body->>'scopeDigest') then
    raise exception 'EVALUATION_PLAN_SUBJECT_MISMATCH' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'schemaVersion',1,
    'workspaceId',p_workspace_id,
    'attemptId',v_attempt.attempt_id,
    'requestProof',v_attempt.request_proof_body || jsonb_build_object('digest',v_attempt.request_proof_digest),
    'candidateManifest',v_attempt.candidate_manifest,
    'routeBindingId',v_binding.route_binding_id,
    'routeBindingDigest',v_binding.binding_digest,
    'routeDecisionId',v_decision.route_decision_id,
    'routeDecisionDigest',v_decision.route_decision_digest,
    'planCandidate',jsonb_build_object('schemaVersion',1,'digest',v_plan_candidate.candidate_digest,
      'body',v_plan_candidate.candidate_body,'resourceUpperBound',v_plan_candidate.resource_upper_bound),
    'evaluationId',v_evaluation.evaluation_id,
    'evaluationInput',v_evaluation.input_body,
    'evaluationResult',v_evaluation.result_body,
    'evaluationInputDigest',v_evaluation.input_digest,
    'evaluationResultDigest',v_evaluation.result_digest
  );
end
$$;

alter function private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)
  to noitra_worker,noitra_verifier;
reset role;
commit;
