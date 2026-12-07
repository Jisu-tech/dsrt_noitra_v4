-- Require the persisted calibrated route receipt to match the prepared execution
-- request before the existing execution-fit and endpoint permit checks can pass.
begin;

grant select on private.execution_attempts, private.execution_attempt_token_fit_v2,
  private.calibrated_route_selections_v2 to noitra_rpc_owner;
grant select on public.route_bindings to noitra_rpc_owner;
set local role noitra_rpc_owner;

alter function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  rename to issue_execution_send_permit_with_execution_fit_v2;
revoke all on function private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;

create function private.issue_execution_send_permit_with_endpoint(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_lease_fence bigint,
  p_attempt_id uuid,p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_attempt private.execution_attempts%rowtype;
  v_fit private.execution_attempt_token_fit_v2%rowtype;
  v_binding public.route_bindings%rowtype;
  v_selection private.calibrated_route_selections_v2%rowtype;
  v_option jsonb;
  v_request jsonb;
  v_route_fit jsonb;
  v_cost jsonb;
  v_option_id text;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.request_proof_digest = p_request_proof_digest;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select * into v_fit from private.execution_attempt_token_fit_v2 f
   where f.workspace_id = p_workspace_id and f.attempt_id = p_attempt_id
     and f.legacy_request_proof_digest = p_request_proof_digest;
  select * into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_attempt.route_binding_id;
  if not found or v_fit.workspace_id is null then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  select * into v_selection from private.calibrated_route_selections_v2 s
   where s.workspace_id = p_workspace_id and s.route_decision_id = v_binding.route_decision_id
     and s.route_binding_id = v_binding.route_binding_id;
  if not found or v_selection.calibrated_binding->>'digest' is distinct from v_selection.calibrated_binding_digest
     or v_selection.calibrated_binding->'allocationBinding'->>'digest' is distinct from v_binding.binding_digest
     or (v_selection.calibrated_binding->'allocationBinding' - 'digest') is distinct from v_binding.binding_body
     or v_selection.calibrated_decision->'routeDecision'->>'status' not in ('selected','selected_approximate')
     or v_selection.calibrated_decision->>'digest' is distinct from v_selection.calibrated_binding->>'calibratedRouteDecisionDigest'
     or v_fit.request_proof_body->>'workspaceId' is distinct from p_workspace_id::text
     or v_fit.request_proof_body->>'attemptId' is distinct from p_attempt_id::text
     or v_fit.request_proof_body->>'routeBindingDigest' is distinct from v_binding.binding_digest then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select assignment.value->>'optionId' into v_option_id
    from jsonb_array_elements(v_selection.calibrated_decision->'routeDecision'->'assignments') assignment(value)
   where assignment.value->>'nodeId' = v_fit.request_proof_body->>'nodeId';
  if v_option_id is null then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select route.value into v_option
    from jsonb_array_elements(v_selection.calibrated_search_input->'routeInput'->'routes') route(value)
   where route.value->>'optionId' = v_option_id
     and route.value->>'nodeId' = v_fit.request_proof_body->>'nodeId'
     and route.value->>'executionKind' = 'model';
  select request.value into v_request
    from jsonb_array_elements(v_selection.calibrated_search_input->'requestBindings') request(value)
   where request.value->>'optionId' = v_option_id;
  -- Route assignments are ordered by node id, so bind the fit profile through the
  -- exact request tuple rather than relying on assignment array position.
  if v_request is not null then
    select fit.value into v_route_fit
      from jsonb_array_elements(v_selection.calibrated_search_input->'tokenFitEvidence') fit(value)
     where fit.value->>'nodeId' = v_request->>'nodeId'
       and fit.value->>'routeRevision' = v_request->>'routeRevision'
       and fit.value->>'adapterRevision' = v_request->>'adapterRevision'
       and fit.value->>'deploymentRevisionId' = v_request->>'deploymentRevisionId'
       and fit.value->>'requestPayloadDigest' = v_request->>'requestPayloadDigest'
       and fit.value->>'profileDigest' = v_request->>'profileDigest';
  end if;
  select envelope.value into v_cost
    from jsonb_array_elements(v_selection.calibrated_search_input->'costEnvelopes') envelope(value)
   where envelope.value->>'optionId' = v_option_id;
  if v_option is null or v_request is null or v_route_fit is null or v_cost is null
     or not (v_selection.token_fit_evidence_digests @> array[v_route_fit->>'digest'])
     or not (v_selection.cost_envelope_digests @> array[v_cost->>'digest'])
     or v_request->>'nodeId' is distinct from v_fit.request_proof_body->>'nodeId'
     or v_request->>'routeRevision' is distinct from v_fit.request_proof_body->>'routeRevision'
     or v_request->>'adapterRevision' is distinct from v_fit.request_proof_body->>'adapterRevision'
     or v_request->>'deploymentRevisionId' is distinct from v_fit.request_proof_body->>'deploymentRevisionId'
     or v_request->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_request->>'requestPayloadDigest' is distinct from v_fit.request_proof_body->>'requestPayloadDigest'
     or v_request->>'profileDigest' is distinct from v_fit.profile_digest
     or v_route_fit->>'profileDigest' is distinct from v_fit.profile_digest
     or v_route_fit->>'requestPayloadDigest' is distinct from v_fit.request_proof_body->>'requestPayloadDigest'
     or v_route_fit->>'tokenizerRevision' is distinct from v_fit.profile_body->>'tokenizerRevision'
     or v_route_fit->>'policyDigest' is distinct from v_fit.evidence_body->>'policyDigest'
     or v_route_fit->>'calibrationDigest' is distinct from v_fit.evidence_body->>'calibrationDigest'
     or v_route_fit->>'modalityProfileDigest' is distinct from v_fit.evidence_body->>'modalityProfileDigest'
     or v_route_fit->'modalityKinds' is distinct from v_fit.evidence_body->'modalityKinds'
     or v_route_fit->>'localInputTokenEstimate' is distinct from v_fit.evidence_body->>'localInputTokenEstimate'
     or v_route_fit->>'maximumObservedPositiveErrorTokens' is distinct from v_fit.evidence_body->>'maximumObservedPositiveErrorTokens'
     or v_route_fit->>'maximumObservedPositiveErrorPpm' is distinct from v_fit.evidence_body->>'maximumObservedPositiveErrorPpm'
     or v_route_fit->>'appliedSafetyMarginTokens' is distinct from v_fit.evidence_body->>'appliedSafetyMarginTokens'
     or v_route_fit->>'inputTokenUpper' is distinct from v_fit.request_proof_body->>'inputTokenUpperBound'
     or v_route_fit->>'maxInputTokens' is distinct from v_fit.request_proof_body->>'maxInputTokens'
     or v_route_fit->>'outputTokenUpper' is distinct from v_fit.request_proof_body->>'reservedOutputTokens'
     or v_route_fit->>'reservedOutputTokens' is distinct from v_fit.request_proof_body->>'reservedOutputTokens'
     or v_route_fit->>'maxOutputTokens' is distinct from v_fit.request_proof_body->>'maxOutputTokens'
     or v_route_fit->>'contextTokenLimit' is distinct from v_fit.request_proof_body->>'contextWindowTokens'
     or v_cost->>'tokenFitEvidenceDigest' is distinct from v_route_fit->>'digest'
     or v_cost->>'optionId' is distinct from v_option_id
     or v_cost->>'nodeId' is distinct from v_request->>'nodeId'
     or v_cost->>'routeRevision' is distinct from v_request->>'routeRevision'
     or v_cost->>'adapterRevision' is distinct from v_request->>'adapterRevision'
     or v_cost->>'deploymentRevisionId' is distinct from v_request->>'deploymentRevisionId'
     or v_cost->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_cost->>'planDigest' is distinct from v_selection.calibrated_decision->'routeInput'->'plan'->>'digest'
     or (v_cost->>'validUntilUtc')::timestamptz <= clock_timestamp()
     or (v_route_fit->>'validUntilUtc')::timestamptz <= clock_timestamp()
     or (v_cost->>'dispatchMustFinishByUtc')::timestamptz <= clock_timestamp()
     or v_attempt.deadline_at > (v_cost->>'dispatchMustFinishByUtc')::timestamptz
     or v_attempt.deadline_at > (v_cost->>'validUntilUtc')::timestamptz
     or v_attempt.deadline_at > (v_route_fit->>'validUntilUtc')::timestamptz then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  return private.issue_execution_send_permit_with_execution_fit_v2(
    p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id,p_request_proof_digest);
end
$$;

alter function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text) owner to noitra_rpc_owner;
revoke all on function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  to noitra_worker;
reset role;
commit;
