begin;
set local role noitra_rpc_owner;

-- RFC 8785-compatible canonical JSON for the proof's constrained ASCII-key,
-- integer-or-string payload. This mirrors the worker's canonical digest input.
create or replace function private.canonical_json_text_v1(p_value jsonb)
returns text language plpgsql immutable strict set search_path = '' as $$
declare
  v_result text;
begin
  case jsonb_typeof(p_value)
    when 'object' then
      select '{' || coalesce(string_agg(to_json(entry.key)::text || ':' || private.canonical_json_text_v1(entry.value), ',' order by entry.key collate "C"), '') || '}'
        into v_result from jsonb_each(p_value) entry;
      return v_result;
    when 'array' then
      select '[' || coalesce(string_agg(private.canonical_json_text_v1(entry.value), ',' order by entry.ordinality), '') || ']'
        into v_result from jsonb_array_elements(p_value) with ordinality entry(value, ordinality);
      return v_result;
    when 'string' then return p_value::text;
    when 'number' then return p_value::text;
    when 'boolean' then return p_value::text;
    when 'null' then return 'null';
    else return null;
  end case;
end
$$;

-- Verify a future-input proof against the immutable route selection, exact
-- request, route-bound class envelope, and future-input byte-bound receipt.
create or replace function private.verify_future_classification_dispatch_proof_v1(
  p_workspace_id uuid,
  p_route_binding_id uuid,
  p_route_decision_id uuid,
  p_node_id text,
  p_request_proof jsonb,
  p_bound_node jsonb
)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  v_selection private.calibrated_route_selections_v2%rowtype;
  v_binding public.route_bindings%rowtype;
  v_proof jsonb;
  v_exact jsonb;
  v_authority jsonb;
  v_envelope jsonb;
  v_request_binding jsonb;
  v_future_bound jsonb;
  v_route_receipt jsonb;
  v_option_id text;
  v_selection_found boolean;
  v_binding_found boolean;
  v_rule_ids text[];
begin
  if p_workspace_id is null or p_route_binding_id is null or p_route_decision_id is null
     or p_node_id is null or p_request_proof is null or p_bound_node is null then
    return false;
  end if;
  v_proof := p_request_proof->'dataClassificationDispatchProof';
  if jsonb_typeof(v_proof) is distinct from 'object' then return false; end if;
  if v_proof ?& array['schemaVersion','assurance','requestPayloadDigest','routeBindingDigest','exactClassification','routeAuthority','digest'] is not true
     or v_proof - array['schemaVersion','assurance','requestPayloadDigest','routeBindingDigest','exactClassification','routeAuthority','digest']::text[] <> '{}'::jsonb
     or v_proof->>'schemaVersion' is distinct from '1'
     or v_proof->>'assurance' is distinct from 'exact_request_classified_within_route_authority'
     or v_proof->>'requestPayloadDigest' is distinct from p_request_proof->>'requestPayloadDigest'
     or v_proof->>'routeBindingDigest' is distinct from p_request_proof->>'routeBindingDigest' then
    return false;
  end if;
  if encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_proof - 'digest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_proof->>'digest' then
    return false;
  end if;
  v_exact := v_proof->'exactClassification';
  v_authority := v_proof->'routeAuthority';
  if jsonb_typeof(v_exact) is distinct from 'object' or jsonb_typeof(v_authority) is distinct from 'object' then
    return false;
  end if;
  if v_exact ?& array['schemaVersion','taxonomyRevision','taxonomyDigest','classifierRevision','contentDigest','requiredDataClasses','matchedRuleIds','dataClassificationDigest'] is not true
     or v_exact - array['schemaVersion','taxonomyRevision','taxonomyDigest','classifierRevision','contentDigest','requiredDataClasses','matchedRuleIds','dataClassificationDigest']::text[] <> '{}'::jsonb
     or v_authority ?& array['kind','futureInputBoundDigest','envelope'] is not true
     or v_authority - array['kind','futureInputBoundDigest','envelope']::text[] <> '{}'::jsonb
     or v_authority->>'kind' is distinct from 'future_upper_set'
     or v_exact->>'schemaVersion' is distinct from '1'
     or v_exact->>'taxonomyRevision' is distinct from 'noitra-data-taxonomy-v1'
     or v_exact->>'taxonomyDigest' is distinct from '4063218bc5a872c5ec9d2b2b02a656857992c98bf3ef74f0b24dd1d346caa728'
     or v_exact->>'classifierRevision' is distinct from 'noitra-provider-text-rules-v1'
     or v_exact->>'dataClassificationDigest' is distinct from p_request_proof->>'dataClassificationDigest'
     or v_exact->'requiredDataClasses' is distinct from p_request_proof->'requiredDataClasses'
     or not private.is_canonical_data_class_set_v1(v_exact->'requiredDataClasses')
     or coalesce(v_exact->>'contentDigest', '') !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_exact - 'dataClassificationDigest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_exact->>'dataClassificationDigest' then
    return false;
  end if;
  if jsonb_typeof(v_exact->'matchedRuleIds') is distinct from 'array' then return false; end if;
  if jsonb_array_length(v_exact->'matchedRuleIds') > 16
     or exists (select 1 from jsonb_array_elements(v_exact->'matchedRuleIds') rule(value)
       where jsonb_typeof(rule.value) is distinct from 'string'
          or rule.value #>> '{}' !~ '^[a-z][a-z0-9_]{0,63}$') then
    return false;
  end if;
  select coalesce(array_agg(rule.value order by rule.value collate "C"), '{}'::text[])
    into v_rule_ids from jsonb_array_elements_text(v_exact->'matchedRuleIds') rule(value);
  if v_exact->'matchedRuleIds' is distinct from to_jsonb(v_rule_ids) then return false; end if;
  v_envelope := v_authority->'envelope';
  if jsonb_typeof(v_envelope) is distinct from 'object' then return false; end if;
  if v_envelope ?& array['schemaVersion','assurance','futureInputBoundDigest','taxonomyRevision','taxonomyDigest','requiredDataClasses','digest'] is not true
     or v_envelope - array['schemaVersion','assurance','futureInputBoundDigest','taxonomyRevision','taxonomyDigest','requiredDataClasses','digest']::text[] <> '{}'::jsonb
     or v_envelope->>'schemaVersion' is distinct from '1'
     or v_envelope->>'assurance' is distinct from 'all_taxonomy_classes_possible'
     or v_envelope->>'taxonomyRevision' is distinct from v_exact->>'taxonomyRevision'
     or v_envelope->>'taxonomyDigest' is distinct from v_exact->>'taxonomyDigest'
     or v_authority->>'futureInputBoundDigest' is distinct from v_envelope->>'futureInputBoundDigest'
     or v_envelope->>'digest' is distinct from p_bound_node->>'dataClassificationDigest'
     or v_envelope->'requiredDataClasses' is distinct from p_bound_node->'requiredDataClasses'
     or v_envelope->'requiredDataClasses' is distinct from '["credential_material","financial_data","health_data","personal_data","security_sensitive","workspace_private"]'::jsonb
     or not private.is_canonical_data_class_set_v1(v_envelope->'requiredDataClasses')
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_envelope - 'digest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_envelope->>'digest'
     or exists (select 1 from jsonb_array_elements_text(v_exact->'requiredDataClasses') c(value)
       where not (v_envelope->'requiredDataClasses' ? c.value)
          or not (p_bound_node->'allowedDataClasses' ? c.value)) then
    return false;
  end if;

  select * into v_selection from private.calibrated_route_selections_v2 s
   where s.workspace_id = p_workspace_id and s.route_binding_id = p_route_binding_id
     and s.route_decision_id = p_route_decision_id;
  v_selection_found := found;
  select * into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = p_route_binding_id
     and b.route_decision_id = p_route_decision_id;
  v_binding_found := found;
  if not v_selection_found
     or not v_binding_found
     or encode(extensions.digest(v_selection.canonical_search_input, 'sha256'), 'hex')
       is distinct from v_selection.calibrated_search_input_digest
     or v_proof->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or p_request_proof->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_selection.calibrated_search_input->'routeInput'->>'schemaVersion' is distinct from '1' then
    return false;
  end if;
  if v_selection.calibrated_decision->>'digest' is distinct from v_selection.calibrated_decision_digest
     or v_selection.calibrated_binding->'allocationBinding'->>'digest' is distinct from v_binding.binding_digest
     or (v_selection.calibrated_binding->'allocationBinding' - 'digest') is distinct from v_binding.binding_body then
    return false;
  end if;
  select assignment.value->>'optionId' into v_option_id
    from jsonb_array_elements(v_selection.calibrated_decision->'routeDecision'->'assignments') assignment(value)
   where assignment.value->>'nodeId' = p_node_id;
  if v_option_id is null then return false; end if;
  select item.value into v_request_binding
    from jsonb_array_elements(v_selection.calibrated_search_input->'requestBindings') item(value)
   where item.value->>'optionId' = v_option_id and item.value->>'nodeId' = p_node_id;
  select item.value->'bound' into v_future_bound
    from jsonb_array_elements(v_selection.calibrated_search_input->'routeInput'->'futureInputBounds') item(value)
   where item.value->>'nodeId' = p_node_id;
  select item.value->'receipt' into v_route_receipt
    from jsonb_array_elements(v_selection.calibrated_search_input->'routeInput'->'classificationReceipts') item(value)
   where item.value->>'nodeId' = p_node_id;
  if v_request_binding is null or v_future_bound is null or v_route_receipt is null
     or v_request_binding->>'futureInputBoundDigest' is distinct from v_authority->>'futureInputBoundDigest'
     or v_request_binding->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_future_bound->>'digest' is distinct from v_authority->>'futureInputBoundDigest'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_future_bound - 'digest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_future_bound->>'digest'
     or v_route_receipt is distinct from v_envelope
     or v_future_bound->>'taxonomyDigest' is distinct from v_envelope->>'taxonomyDigest'
     or v_future_bound->>'taxonomyRevision' is distinct from v_envelope->>'taxonomyRevision'
     or v_future_bound->'requiredDataClasses' is distinct from v_envelope->'requiredDataClasses' then
    return false;
  end if;
  return true;
end
$$;

revoke all on function private.canonical_json_text_v1(jsonb) from public, anon, authenticated, service_role, noitra_web, noitra_worker;
revoke all on function private.verify_future_classification_dispatch_proof_v1(uuid,uuid,uuid,text,jsonb,jsonb) from public, anon, authenticated, service_role, noitra_web;

-- Verify route-time future-fit evidence against the exact request's current
-- calibrated proof and the same immutable calibration policy/sample set.
create or replace function private.verify_future_input_token_fit_v1(
  p_workspace_id uuid, p_evidence jsonb, p_bound jsonb, p_request_binding jsonb,
  p_actual_proof jsonb, p_actual_evidence jsonb, p_actual_profile jsonb
)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_expected_upper numeric;
  v_expected_margin numeric;
  v_ids jsonb;
begin
  if p_workspace_id is null or jsonb_typeof(p_evidence) is distinct from 'object' then return false; end if;
  if jsonb_typeof(p_bound) is distinct from 'object'
     or jsonb_typeof(p_request_binding) is distinct from 'object'
     or jsonb_typeof(p_actual_proof) is distinct from 'object'
     or jsonb_typeof(p_actual_evidence) is distinct from 'object'
     or jsonb_typeof(p_actual_profile) is distinct from 'object' then
    return false;
  end if;
  if jsonb_typeof(p_evidence->'contributingObservationIds') is distinct from 'array' then return false; end if;
  if p_evidence ?& array['schemaVersion','assurance','futureInputBoundDigest','providerRequestByteCeiling','profileDigest','policyDigest','calibrationDigest','apiSurface','requestedModelId','deploymentRevisionId','routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityProfileDigest','localInputTokenCeiling','maximumObservedPositiveErrorTokens','maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds','newestObservationAtUtc','measuredAtUtc','validUntilUtc','digest'] is not true
     or p_evidence - array['schemaVersion','assurance','futureInputBoundDigest','providerRequestByteCeiling','profileDigest','policyDigest','calibrationDigest','apiSurface','requestedModelId','deploymentRevisionId','routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityProfileDigest','localInputTokenCeiling','maximumObservedPositiveErrorTokens','maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds','newestObservationAtUtc','measuredAtUtc','validUntilUtc','digest']::text[] <> '{}'::jsonb
     or p_evidence->>'schemaVersion' is distinct from '1'
     or p_evidence->>'assurance' is distinct from 'byte_ceiling_with_empirical_margin_not_guarantee'
     or p_evidence->>'digest' !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(p_evidence - 'digest'), 'UTF8'), 'sha256'), 'hex') is distinct from p_evidence->>'digest'
     or jsonb_typeof(p_bound) is distinct from 'object'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(p_bound - 'digest'), 'UTF8'), 'sha256'), 'hex') is distinct from p_bound->>'digest'
     or p_evidence->>'futureInputBoundDigest' is distinct from p_bound->>'digest'
     or p_request_binding->>'futureInputBoundDigest' is distinct from p_bound->>'digest'
     or p_evidence->>'providerRequestByteCeiling' is distinct from p_bound->>'maximumProviderRequestUtf8Bytes'
     or p_evidence->>'localInputTokenCeiling' is distinct from p_evidence->>'providerRequestByteCeiling'
     or p_evidence->>'profileDigest' is distinct from p_request_binding->>'profileDigest'
     or p_evidence->>'routeRevision' is distinct from p_request_binding->>'routeRevision'
     or p_evidence->>'adapterRevision' is distinct from p_request_binding->>'adapterRevision'
     or p_evidence->>'deploymentRevisionId' is distinct from p_request_binding->>'deploymentRevisionId'
     or p_evidence->>'profileDigest' is distinct from p_actual_proof->>'tokenCounterProfileDigest'
     or p_evidence->>'profileDigest' is distinct from p_actual_evidence->>'profileDigest'
     or p_evidence->>'policyDigest' is distinct from p_actual_evidence->>'policyDigest'
     or p_evidence->>'calibrationDigest' is distinct from p_actual_evidence->>'calibrationDigest'
     or p_evidence->>'apiSurface' is distinct from p_actual_profile->>'apiSurface'
     or p_evidence->>'requestedModelId' is distinct from p_actual_proof->>'requestedModelId'
     or p_evidence->>'deploymentRevisionId' is distinct from p_actual_proof->>'deploymentRevisionId'
     or p_evidence->>'routeRevision' is distinct from p_actual_proof->>'routeRevision'
     or p_evidence->>'adapterRevision' is distinct from p_actual_proof->>'adapterRevision'
     or p_evidence->>'serializerRevision' is distinct from p_actual_profile->>'serializerRevision'
     or p_evidence->>'tokenizerRevision' is distinct from p_actual_profile->>'tokenizerRevision'
     or p_evidence->>'modalityProfileDigest' is distinct from p_actual_profile->>'modalityProfileDigest'
     or p_actual_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or p_evidence->>'maxInputTokens' is distinct from p_actual_proof->>'maxInputTokens'
     or p_evidence->>'reservedOutputTokens' is distinct from p_actual_proof->>'reservedOutputTokens'
     or p_evidence->>'maxOutputTokens' is distinct from p_actual_proof->>'maxOutputTokens'
     or p_evidence->>'contextWindowTokens' is distinct from p_actual_proof->>'contextWindowTokens'
     or p_actual_proof->>'requestPayloadBytes' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_actual_proof->>'localInputTokenEstimate' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_actual_proof->>'inputTokenUpperBound' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'providerRequestByteCeiling' !~ '^[1-9][0-9]{0,6}$'
     or p_evidence->>'localInputTokenCeiling' !~ '^[1-9][0-9]{0,6}$'
     or (p_evidence->>'providerRequestByteCeiling')::numeric > 5242880
     or p_evidence->>'maximumObservedPositiveErrorTokens' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'maximumObservedPositiveErrorPpm' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'appliedSafetyMarginTokens' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'inputTokenUpperBound' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'maxInputTokens' !~ '^[1-9][0-9]{0,9}$'
     or p_evidence->>'reservedOutputTokens' !~ '^[1-9][0-9]{0,9}$'
     or p_evidence->>'maxOutputTokens' !~ '^[1-9][0-9]{0,9}$'
     or p_evidence->>'contextWindowTokens' !~ '^[1-9][0-9]{0,9}$'
     or jsonb_array_length(p_evidence->'contributingObservationIds') < 8
     or jsonb_array_length(p_evidence->'contributingObservationIds') > 100000
     or p_evidence->>'sampleCount' !~ '^[1-9][0-9]{0,5}$'
     or (p_evidence->>'sampleCount')::integer < 8 or (p_evidence->>'sampleCount')::integer > 100000
     or jsonb_array_length(p_evidence->'contributingObservationIds') <> (p_evidence->>'sampleCount')::integer
     or exists (select 1 from jsonb_array_elements(p_evidence->'contributingObservationIds') id(value)
       where jsonb_typeof(id.value) is distinct from 'string'
          or id.value #>> '{}' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
    return false;
  end if;
  select coalesce(jsonb_agg(id.value order by id.value #>> '{}' collate "C"), '[]'::jsonb)
    into v_ids from jsonb_array_elements(p_evidence->'contributingObservationIds') id(value);
  if v_ids is distinct from p_evidence->'contributingObservationIds' then return false; end if;

  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_evidence->>'profileDigest'
     and p.policy_digest = p_evidence->>'policyDigest';
  if not found
     or p_evidence->'contributingObservationIds' is distinct from p_actual_evidence->'contributingObservationIds'
     or p_evidence->>'sampleCount' is distinct from p_actual_evidence->>'sampleCount'
     or p_evidence->>'maximumObservedPositiveErrorTokens' is distinct from p_actual_evidence->>'maximumObservedPositiveErrorTokens'
     or p_evidence->>'maximumObservedPositiveErrorPpm' is distinct from p_actual_evidence->>'maximumObservedPositiveErrorPpm'
     or p_evidence->>'newestObservationAtUtc' is distinct from p_actual_evidence->>'newestObservationAtUtc'
     or p_evidence->>'validUntilUtc' is distinct from p_actual_evidence->>'validUntilUtc'
     or (p_evidence->>'measuredAtUtc')::timestamptz > (p_actual_evidence->>'measuredAtUtc')::timestamptz
     or (p_evidence->>'newestObservationAtUtc')::timestamptz > (p_evidence->>'measuredAtUtc')::timestamptz
     or (p_evidence->>'measuredAtUtc')::timestamptz >= (p_evidence->>'validUntilUtc')::timestamptz then
    return false;
  end if;
  v_expected_margin := (v_policy.policy_body->>'safetyMarginTokens')::numeric
    + ceil((p_evidence->>'localInputTokenCeiling')::numeric
      * (v_policy.policy_body->>'safetyMarginPpm')::numeric / 1000000);
  v_expected_upper := (p_evidence->>'localInputTokenCeiling')::numeric
    + greatest((p_evidence->>'maximumObservedPositiveErrorTokens')::numeric,
      ceil((p_evidence->>'localInputTokenCeiling')::numeric
        * (p_evidence->>'maximumObservedPositiveErrorPpm')::numeric / 1000000))
    + v_expected_margin;
  return (p_evidence->>'appliedSafetyMarginTokens')::numeric = v_expected_margin
    and (p_evidence->>'inputTokenUpperBound')::numeric = v_expected_upper
    and v_expected_upper <= 2147483647
    and v_expected_upper <= (p_evidence->>'maxInputTokens')::numeric
    and (p_evidence->>'maxInputTokens')::numeric + (p_evidence->>'reservedOutputTokens')::numeric
      <= (p_evidence->>'contextWindowTokens')::numeric
    and v_expected_upper + (p_evidence->>'reservedOutputTokens')::numeric
      <= (p_evidence->>'contextWindowTokens')::numeric
    and (p_evidence->>'reservedOutputTokens')::numeric <= (p_evidence->>'maxOutputTokens')::numeric
    and (p_actual_proof->>'requestPayloadBytes')::numeric <= (p_evidence->>'providerRequestByteCeiling')::numeric
    and (p_actual_proof->>'localInputTokenEstimate')::numeric <= (p_evidence->>'localInputTokenCeiling')::numeric
    and (p_actual_proof->>'inputTokenUpperBound')::numeric <= v_expected_upper;
end
$$;
revoke all on function private.verify_future_input_token_fit_v1(uuid,jsonb,jsonb,jsonb,jsonb,jsonb,jsonb) from public, anon, authenticated, service_role, noitra_web, noitra_worker;

-- Preserve the classification proof across the V2 token-fit sidecar.
create or replace function private.record_execution_attempt_token_fit_v2(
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
       'allowedOutputBytes','allowedOutputTokens','deadlineUtc','createdAtUtc','dataClassificationDispatchProof']::text[] <> '{}'::jsonb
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
     or v_attempt.request_proof_body->'dataClassificationDispatchProof' is distinct from v_proof->'dataClassificationDispatchProof'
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

-- Apply the same proof check when granting and consuming the one-send permit.
create or replace function private.issue_execution_send_permit(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_source_receipt jsonb;
  v_source_kind text;
  v_now timestamptz;
  v_expiry timestamptz;
  v_permit_id uuid;
  v_event_seq integer;
  v_allocation_count integer;
  v_ready_allocation_count integer;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  -- Match the established lock order: node lease, attempt, then source rows.
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update;
  if not found or v_attempt.dispatch_state <> 'prepared'
     or v_attempt.content_state <> 'none' or v_attempt.settlement_state <> 'unstarted'
     or v_attempt.finished_at is not null or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_digest <> p_request_proof_digest
     or exists (select 1 from private.execution_send_permits p
       where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if not exists (select 1 from public.workspaces w
       where w.id = p_workspace_id and w.state = 'active')
     or not exists (select 1 from public.runs r
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id
         and r.status in ('queued','running'))
     or not exists (select 1 from public.memberships m join public.runs r
       on r.workspace_id = m.workspace_id and r.user_id = m.user_id
       where m.workspace_id = p_workspace_id and r.id = v_job.run_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = p_workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select b.* into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_job.route_binding_id
     and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
     and b.stage_generation = v_job.stage_generation for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_job.route_decision_id
     and d.run_id = v_job.run_id and d.lane_id = v_job.lane_id
     and d.stage_generation = v_job.stage_generation for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id for share;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind not in ('search','baseline')
     or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_node.execution_kind <> 'model'
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_binding.binding_digest
     or v_attempt.request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_binding.binding_body->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from coalesce(v_decision.decision_input->>'dataPolicyDigest',v_decision.decision_input#>>'{baselineContract,boundNode,dataPolicyDigest}')
     or (case when v_attempt.request_proof_body ? 'dataClassificationDispatchProof' then
       not private.verify_future_classification_dispatch_proof_v1(
         p_workspace_id, v_job.route_binding_id, v_decision.route_decision_id, v_job.node_id,
         v_attempt.request_proof_body, v_node.bound_node)
       else (v_attempt.request_proof_body->>'dataClassificationDigest' is distinct from v_node.bound_node->>'dataClassificationDigest'         or v_attempt.request_proof_body->'requiredDataClasses' is distinct from v_node.bound_node->'requiredDataClasses'         or (v_decision.decision_kind='search' and not exists (
       select 1 from jsonb_array_elements(
         case when jsonb_typeof(v_decision.decision_input->'classificationReceipts') = 'array'
           then v_decision.decision_input->'classificationReceipts' else '[]'::jsonb end
       ) receipt(value)
        where receipt.value->>'nodeId' = v_job.node_id
          and receipt.value#>>'{receipt,dataClassificationDigest}' = v_attempt.request_proof_body->>'dataClassificationDigest'
          and receipt.value#>'{receipt,requiredDataClasses}' = v_attempt.request_proof_body->'requiredDataClasses'
          and receipt.value#>>'{receipt,schemaVersion}' = '1'
          and receipt.value#>>'{receipt,taxonomyRevision}' = 'noitra-data-taxonomy-v1'
          and receipt.value#>>'{receipt,classifierRevision}' = 'noitra-provider-text-rules-v1'
          and private.is_canonical_data_class_set_v1(receipt.value#>'{receipt,requiredDataClasses}')
     ))         or (v_decision.decision_kind='baseline' and (
       v_decision.decision_input#>>'{baselineContract,classificationReceipt,dataClassificationDigest}' is distinct from v_attempt.request_proof_body->>'dataClassificationDigest'         or v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}' is distinct from v_attempt.request_proof_body->'requiredDataClasses'         or v_decision.decision_input#>>'{baselineContract,classificationReceipt,schemaVersion}' is distinct from '1'         or v_decision.decision_input#>>'{baselineContract,classificationReceipt,taxonomyRevision}' is distinct from 'noitra-data-taxonomy-v1'         or v_decision.decision_input#>>'{baselineContract,classificationReceipt,classifierRevision}' is distinct from 'noitra-provider-text-rules-v1'         or not private.is_canonical_data_class_set_v1(v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}')
     ))) end)
     or not private.is_canonical_data_class_set_v1(v_attempt.request_proof_body->'requiredDataClasses')
     or not private.is_canonical_data_class_set_v1(v_node.bound_node->'allowedDataClasses')
     or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
       where c.value not in ('credential_material','financial_data','health_data','personal_data','security_sensitive','workspace_private')
          or not (v_node.bound_node->'allowedDataClasses' ? c.value)) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_source_kind := v_attempt.request_proof_body->>'credentialSourceKind';
  if v_source_kind = 'byok_entitlement' then
    v_source_receipt := private.read_execution_byok_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    if v_source_receipt->>'attemptId' is distinct from p_attempt_id::text
       or v_source_receipt->>'workerId' is distinct from p_worker::text
       or v_source_receipt->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or v_source_receipt#>>'{currentByokSource,routeBinding,dataPolicyDigest}'
         is distinct from v_attempt.request_proof_body->>'dataPolicyDigest' then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
  elsif v_source_kind = 'managed_pool_grant' then
    v_source_receipt := private.read_execution_managed_grant_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    if v_source_receipt->>'attemptId' is distinct from p_attempt_id::text
       or v_source_receipt->>'workerId' is distinct from p_worker::text
       or v_source_receipt->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or jsonb_typeof(v_source_receipt#>'{currentManagedGrantSource,grant,allowedDataClasses}') is distinct from 'array'
       or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
         where not (v_source_receipt#>'{currentManagedGrantSource,grant,allowedDataClasses}' ? c.value)) then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
  else
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select count(*)::integer into v_allocation_count
    from public.route_bound_node_allocations a
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
  select count(*)::integer into v_ready_allocation_count
    from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id
      and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
      and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
      and h.resource_unit = a.resource_unit
    join public.reservations r on r.workspace_id = h.workspace_id
      and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
      and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
      and r.resource_unit = h.resource_unit
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     and r.state = 'held';
  if v_allocation_count < 1 or v_allocation_count <> v_ready_allocation_count then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if v_job.lease_until <= v_now or v_attempt.deadline_at <= v_now
     or v_node.deadline_at <= v_now then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  v_expiry := least(v_now + interval '2 seconds', v_attempt.deadline_at, v_node.deadline_at);
  if v_expiry <= v_now then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  v_permit_id := gen_random_uuid();
  insert into private.execution_send_permits(
    workspace_id,permit_id,attempt_id,run_id,lane_id,route_binding_id,stage_generation,
    node_id,attempt_ordinal,worker_id,lease_fence,request_proof_digest,route_binding_digest,
    issued_at,expires_at
  ) values (
    p_workspace_id,v_permit_id,p_attempt_id,v_job.run_id,v_job.lane_id,v_job.route_binding_id,
    v_job.stage_generation,v_job.node_id,v_attempt.attempt_ordinal,p_worker,p_lease_fence,
    v_attempt.request_proof_digest,v_attempt.route_binding_digest,v_now,v_expiry
  );
  update private.execution_attempts set dispatch_state = 'send_permitted',
    settlement_state = 'reserved',updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and dispatch_state = 'prepared' and settlement_state = 'unstarted';
  if not found then raise exception 'EXECUTION_ATTEMPT_STATE_CHANGED' using errcode = '40001'; end if;

  insert into private.execution_permit_events(workspace_id,permit_id,attempt_id,state)
    values (p_workspace_id,v_permit_id,p_attempt_id,'issued');
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'send_permitted','send_permitted','none','reserved');

  return jsonb_build_object('schemaVersion',1,'outcome','issued','permit',jsonb_build_object(
    'schemaVersion',1,'permitId',v_permit_id,'attemptId',p_attempt_id,
    'workspaceId',p_workspace_id,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'nodeId',v_job.node_id,'bindingGeneration',v_job.stage_generation,
    'attemptOrdinal',v_attempt.attempt_ordinal,'workerId',p_worker,
    'leaseFence',v_job.fence::text,'requestProofDigest',v_attempt.request_proof_digest,
    'routeBindingDigest',v_attempt.route_binding_digest,'state','issued',
    'issuedAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAtUtc',to_char(v_expiry at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
end
$$;
create or replace function private.read_execution_model_identity_source(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_MODEL_IDENTITY_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select jsonb_build_object('schemaVersion',1,'workerId',p_worker,
    'workspaceId',v_job.workspace_id,'executionJobId',v_job.execution_job_id,
    'routeBindingId',binding.route_binding_id,'routeBindingDigest',binding.binding_digest,
    'runId',v_job.run_id,'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,
    'nodeId',v_job.node_id,'leaseFence',v_job.fence::text,
    'deploymentRevisionId',deployment.id,'providerId',deployment.registry_provider_id,
    'modelIdentityId',deployment.model_identity_id,'requestedModelId',deployment.model_id)
    into v_source
    from public.route_bindings binding
    join public.route_bound_nodes node on node.workspace_id=binding.workspace_id
      and node.route_binding_id=binding.route_binding_id and node.run_id=binding.run_id
      and node.lane_id=binding.lane_id and node.stage_generation=binding.stage_generation
      and node.node_id=v_job.node_id and node.execution_kind='model'
    join public.route_decisions decision on decision.workspace_id=binding.workspace_id
      and decision.route_decision_id=binding.route_decision_id and decision.run_id=binding.run_id
      and decision.lane_id=binding.lane_id and decision.stage_generation=binding.stage_generation
      and decision.status in ('selected','selected_approximate')

    join public.deployment_revisions deployment on deployment.id=node.deployment_revision_id
      and deployment.registry_provider_id is not null and deployment.model_identity_id is not null
      and deployment.model_id is not null and deployment.lifecycle_state in ('verified','active')
      and deployment.valid_until > clock_timestamp()
   where binding.workspace_id=v_job.workspace_id and binding.route_binding_id=v_job.route_binding_id
     and binding.run_id=v_job.run_id and binding.lane_id=v_job.lane_id
     and binding.stage_generation=v_job.stage_generation
     and ((decision.decision_kind='search' and decision.plan_digest is not null)
       or (decision.decision_kind='baseline' and decision.mode='work' and decision.lane_kind='raw'
         and decision.plan_digest is null
         and decision.baseline_contract_digest=decision.decision_input#>>'{baselineContract,digest}'
         and decision.decision_input#>'{baselineContract,boundNode}'=node.bound_node));
  if v_source is null then
    raise exception 'EXECUTION_MODEL_IDENTITY_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_source;
end
$$;
create or replace function private.read_execution_byok_authority_source(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_fence bigint,
  p_attempt_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_quote public.quotes%rowtype;
  v_mode text;
  v_pinned_authority jsonb;
  v_pinned_byok jsonb;
  v_operation text;
  v_current_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_EXECUTION_BYOK_AUTHORITY_REQUEST' using errcode = 'P0001';
  end if;

  select * into v_job
    from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id for share;
  if not found or v_run.status not in ('queued','running')
     or not exists (select 1 from public.workspaces w
       where w.id = v_job.workspace_id and w.state = 'active')
     or not exists (select 1 from public.memberships m
       where m.workspace_id = v_job.workspace_id and m.user_id = v_run.user_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = v_job.workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = v_job.workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = v_job.workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_node from public.route_bound_nodes n
   where n.workspace_id = v_job.workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_node.execution_kind <> 'model'
     or v_node.credential_source_kind <> 'byok_entitlement'
     or v_node.grant_ref is null or v_node.deployment_revision_id is null
     or v_node.credential_epoch is null then
    raise exception 'EXECUTION_BYOK_NODE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = v_job.workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_fence
   for share;
  if not found or v_attempt.content_state <> 'none'
     or not (
       (v_attempt.dispatch_state = 'prepared' and v_attempt.settlement_state = 'unstarted')
       or (v_attempt.dispatch_state = 'send_permitted' and v_attempt.settlement_state = 'reserved'
         and exists (select 1 from private.execution_send_permits p
           where p.workspace_id = v_attempt.workspace_id and p.attempt_id = v_attempt.attempt_id
             and p.worker_id = p_worker and p.lease_fence = p_fence and p.state = 'consumed'
             and p.request_proof_digest = v_attempt.request_proof_digest
             and p.route_binding_digest = v_attempt.route_binding_digest
             and p.consumed_at is not null)))
     or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_body->>'credentialSourceKind' <> 'byok_entitlement'
     or v_attempt.request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_attempt.request_proof_body->>'credentialEpoch' <> v_node.credential_epoch::text
     or v_attempt.request_proof_body->>'deploymentRevisionId' <> v_node.deployment_revision_id::text
     or v_attempt.request_proof_body->>'attemptId' <> p_attempt_id::text
     or v_attempt.request_proof_body->>'workspaceId' <> v_job.workspace_id::text
     or v_attempt.request_proof_body->>'runId' <> v_job.run_id::text
     or v_attempt.request_proof_body->>'laneId' <> v_job.lane_id::text
     or v_attempt.request_proof_body->>'nodeId' <> v_job.node_id
     or v_attempt.request_proof_body->>'bindingGeneration' <> v_job.stage_generation::text
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_attempt.route_binding_digest then
    raise exception 'EXECUTION_BYOK_ATTEMPT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id = v_run.workspace_id and q.id = v_run.quote_id
     and q.user_id = v_run.user_id and q.consumed_run_id = v_run.id
   for share;
  if not found then raise exception 'EXECUTION_QUOTE_UNAVAILABLE' using errcode = 'P0001'; end if;
  v_mode := case v_run.kind when 'work' then 'work' when 'war_soul' then 'war_soul' when 'war_noitra' then 'war_noitra' else null end;
  v_pinned_authority := v_quote.pins->'routeAuthoritySource';
  if v_mode is null or jsonb_typeof(v_pinned_authority) is distinct from 'object'
     or v_pinned_authority->>'workspaceId' is distinct from v_run.workspace_id::text
     or v_pinned_authority->>'ownerId' is distinct from v_run.user_id::text
     or v_pinned_authority#>>'{routePins,mode}' is distinct from v_mode
     or jsonb_typeof(v_pinned_authority->'byokSources') is distinct from 'array'
     or jsonb_array_length(v_pinned_authority->'byokSources') <> 1
     or v_pinned_authority#>>'{routePins,baseline,credentialHandleId}' is null
     or v_pinned_authority#>>'{routePins,baseline,deploymentRevisionId}' <> v_node.deployment_revision_id::text
     or v_pinned_authority#>>'{routePins,baseline,credentialEpoch}' <> v_node.credential_epoch::text then
    raise exception 'EXECUTION_BYOK_QUOTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select source.value into v_pinned_byok
    from jsonb_array_elements(v_pinned_authority->'byokSources') source(value)
   where source.value->>'bindingId' = v_node.grant_ref::text
     and source.value->>'workspaceId' = v_run.workspace_id::text
     and source.value->>'ownerId' = v_run.user_id::text;
  if v_pinned_byok is null
     or v_pinned_byok->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_pinned_byok#>>'{routeBinding,deploymentRevisionId}' <> v_node.deployment_revision_id::text
     or v_pinned_byok#>>'{credentialHandle,id}' <> v_pinned_authority#>>'{routePins,baseline,credentialHandleId}'
     or v_pinned_byok#>>'{credentialHandle,epoch}' <> v_node.credential_epoch::text then
    raise exception 'EXECUTION_BYOK_ROUTE_NOT_QUOTE_PINNED' using errcode = 'P0001';
  end if;

  select b.operation into v_operation
    from public.registry_effective_route_bindings b
   where b.workspace_id = v_run.workspace_id and b.binding_id = v_node.grant_ref
     and b.owner_id = v_run.user_id and b.deployment_revision_id = v_node.deployment_revision_id
     and b.credential_epoch = v_node.credential_epoch
     and b.credential_handle_id = (v_pinned_authority#>>'{routePins,baseline,credentialHandleId}')::uuid;
  if v_operation is null or v_operation <> v_pinned_byok->>'operation'
     or v_attempt.request_proof_body->>'operation' is distinct from v_operation then
    raise exception 'EXECUTION_BYOK_OPERATION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_current_source := private.read_byok_route_authority_source(
    v_run.user_id, v_run.workspace_id, v_node.grant_ref, v_operation);
  if v_current_source->>'bindingId' is distinct from v_pinned_byok->>'bindingId'
     or v_current_source->>'operation' is distinct from v_pinned_byok->>'operation'
     or v_current_source->'routeBinding' is distinct from v_pinned_byok->'routeBinding'
     or v_current_source->'entitlement'->>'id' is distinct from v_pinned_byok->'entitlement'->>'id'
     or v_current_source->'entitlement'->>'evidenceDigest' is distinct from v_pinned_byok->'entitlement'->>'evidenceDigest'
     or v_current_source->'credentialHandle'->>'id' is distinct from v_pinned_byok->'credentialHandle'->>'id'
     or v_current_source->'credentialHandle'->>'epoch' is distinct from v_pinned_byok->'credentialHandle'->>'epoch'
     or v_attempt.request_proof_body->>'providerId' is distinct from v_current_source->>'providerId'
     or v_attempt.request_proof_body->>'modelIdentityId' is distinct from v_current_source->>'modelIdentityId'
     or v_attempt.request_proof_body->>'requestedModelId' is distinct from v_current_source->>'requestedModelId'
     or v_attempt.request_proof_body->>'endpointConfigDigest' is distinct from v_current_source->'routeBinding'->>'configDigest' then
    raise exception 'EXECUTION_BYOK_SOURCE_MISMATCH' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'schemaVersion', 1,
    'checkedAtUtc', v_current_source->>'capturedAtUtc',
    'workerId', p_worker,
    'workspaceId', v_job.workspace_id,
    'executionJobId', v_job.execution_job_id,
    'routeBindingId', v_job.route_binding_id,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation,
    'nodeId', v_job.node_id,
    'leaseFence', v_job.fence::text,
    'leaseUntilUtc', v_job.lease_until,
    'attemptId', v_attempt.attempt_id,
    'attemptOrdinal', v_attempt.attempt_ordinal,
    'routeBindingDigest', v_attempt.route_binding_digest,
    'mode', v_mode,
    'routeAdmissionPins', v_quote.pins->'routeAdmissionPins',
    'routeAuthoritySource', v_pinned_authority,
    'requestProofBody', v_attempt.request_proof_body,
    'currentByokSource', v_current_source
  );
end
$$;

create or replace function private.consume_execution_send_permit(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_permit_id uuid,
  p_attempt_id uuid,
  p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_permit private.execution_send_permits%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_allocation record;
  v_allocation_count integer := 0;
  v_ready_allocation_count integer := 0;
  v_event_seq integer;
  v_now timestamptz;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_permit_id is null
     or p_attempt_id is null or p_request_proof_digest is null
     or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  -- Lock ordering follows preparation: node lease, attempt, then permit.
  select j.* into v_job
    from private.execution_node_jobs j
    join private.execution_attempts a on a.workspace_id = j.workspace_id
      and a.route_binding_id = j.route_binding_id and a.run_id = j.run_id
      and a.lane_id = j.lane_id and a.stage_generation = j.stage_generation
      and a.node_id = j.node_id
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
     and j.execution_kind = 'model' and a.attempt_id = p_attempt_id
     and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update of j;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_lease_fence or v_job.lease_until <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update;
  if not found or v_attempt.dispatch_state <> 'send_permitted'
     or v_attempt.content_state <> 'none' or v_attempt.settlement_state <> 'unstarted'
     or v_attempt.finished_at is not null or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_digest <> p_request_proof_digest then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select p.* into v_permit from private.execution_send_permits p
   where p.workspace_id = p_workspace_id and p.permit_id = p_permit_id
     and p.attempt_id = p_attempt_id
   for update;
  if not found or v_permit.state <> 'issued'
     or v_permit.worker_id <> p_worker or v_permit.lease_fence <> p_lease_fence
     or v_permit.request_proof_digest <> p_request_proof_digest
     or v_permit.run_id <> v_job.run_id or v_permit.lane_id <> v_job.lane_id
     or v_permit.route_binding_id <> v_job.route_binding_id
     or v_permit.stage_generation <> v_job.stage_generation or v_permit.node_id <> v_job.node_id
     or v_permit.attempt_ordinal <> v_attempt.attempt_ordinal
     or v_permit.route_binding_digest <> v_attempt.route_binding_digest
     or v_permit.expires_at <= clock_timestamp()
     or v_permit.expires_at > v_attempt.deadline_at then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if v_permit.issued_at > v_now or v_permit.expires_at <= v_now
     or not exists (select 1 from public.workspaces w
       where w.id = p_workspace_id and w.state = 'active')
     or not exists (select 1 from public.runs r
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id
         and r.status in ('queued','running'))
     or not exists (select 1 from public.memberships m join public.runs r
       on r.workspace_id = m.workspace_id and r.user_id = m.user_id
       where m.workspace_id = p_workspace_id and r.id = v_job.run_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = p_workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select b.* into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_job.route_binding_id
     and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
     and b.stage_generation = v_job.stage_generation
   for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_job.route_decision_id
     and d.run_id = v_job.run_id and d.lane_id = v_job.lane_id
     and d.stage_generation = v_job.stage_generation
   for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_permit.route_binding_digest <> v_binding.binding_digest
     or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind not in ('search','baseline')
     or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_node.execution_kind <> 'model'
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_binding.binding_digest
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_binding.binding_body->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from coalesce(v_decision.decision_input->>'dataPolicyDigest',v_decision.decision_input#>>'{baselineContract,boundNode,dataPolicyDigest}')
     or (case when v_attempt.request_proof_body ? 'dataClassificationDispatchProof' then
       not private.verify_future_classification_dispatch_proof_v1(
         p_workspace_id, v_job.route_binding_id, v_decision.route_decision_id, v_job.node_id,
         v_attempt.request_proof_body, v_node.bound_node)
       else (v_attempt.request_proof_body->>'dataClassificationDigest' is distinct from v_node.bound_node->>'dataClassificationDigest'         or v_attempt.request_proof_body->'requiredDataClasses' is distinct from v_node.bound_node->'requiredDataClasses'         or (v_decision.decision_kind='search' and not exists (
       select 1 from jsonb_array_elements(
         case when jsonb_typeof(v_decision.decision_input->'classificationReceipts') = 'array'
           then v_decision.decision_input->'classificationReceipts' else '[]'::jsonb end
       ) receipt(value)
        where receipt.value->>'nodeId' = v_job.node_id
          and receipt.value#>>'{receipt,dataClassificationDigest}' = v_attempt.request_proof_body->>'dataClassificationDigest'
          and receipt.value#>'{receipt,requiredDataClasses}' = v_attempt.request_proof_body->'requiredDataClasses'
          and receipt.value#>>'{receipt,schemaVersion}' = '1'
          and receipt.value#>>'{receipt,taxonomyRevision}' = 'noitra-data-taxonomy-v1'
          and receipt.value#>>'{receipt,classifierRevision}' = 'noitra-provider-text-rules-v1'
          and private.is_canonical_data_class_set_v1(receipt.value#>'{receipt,requiredDataClasses}')
     ))         or (v_decision.decision_kind='baseline' and (
       v_decision.mode<>'work' or v_decision.lane_kind<>'raw'         or v_decision.plan_digest is not null         or v_decision.baseline_contract_digest is distinct from v_decision.decision_input#>>'{baselineContract,digest}'         or v_decision.baseline_contract_digest is distinct from v_binding.binding_body->>'baselineContractDigest'         or v_decision.decision_input#>>'{baselineContract,workspaceId}' is distinct from p_workspace_id::text         or v_decision.decision_input#>>'{baselineContract,runId}' is distinct from v_job.run_id::text         or v_decision.decision_input#>>'{baselineContract,laneId}' is distinct from v_job.lane_id::text         or v_decision.decision_input#>>'{baselineContract,stageGeneration}' is distinct from v_job.stage_generation::text         or v_decision.decision_input#>'{baselineContract,boundNode}' is distinct from v_node.bound_node         or v_decision.decision_input#>>'{baselineContract,classificationReceipt,dataClassificationDigest}' is distinct from v_attempt.request_proof_body->>'dataClassificationDigest'         or v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}' is distinct from v_attempt.request_proof_body->'requiredDataClasses'         or v_decision.decision_input#>>'{baselineContract,classificationReceipt,schemaVersion}' is distinct from '1'         or v_decision.decision_input#>>'{baselineContract,classificationReceipt,taxonomyRevision}' is distinct from 'noitra-data-taxonomy-v1'         or v_decision.decision_input#>>'{baselineContract,classificationReceipt,classifierRevision}' is distinct from 'noitra-provider-text-rules-v1'         or not private.is_canonical_data_class_set_v1(v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}')
     ))) end)
     or not private.is_canonical_data_class_set_v1(v_attempt.request_proof_body->'requiredDataClasses')
     or not private.is_canonical_data_class_set_v1(v_node.bound_node->'allowedDataClasses')
     or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
       where not (v_node.bound_node->'allowedDataClasses' ? c.value)) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select count(*)::integer into v_allocation_count
    from public.route_bound_node_allocations a
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
  select count(*)::integer into v_ready_allocation_count
    from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id
      and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
      and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
      and h.resource_unit = a.resource_unit
    join public.reservations r on r.workspace_id = h.workspace_id
      and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
      and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
      and r.resource_unit = h.resource_unit
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     and r.state = 'held';
  if v_allocation_count < 1 or v_allocation_count <> v_ready_allocation_count then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  if exists (select 1 from public.route_bound_node_allocations a
      where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
        and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
        and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id)
     is not true then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  for v_allocation in
    select a.allocation_id, h.upper_units
      from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
      join public.reservations r on r.workspace_id = h.workspace_id
        and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
        and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
        and r.resource_unit = h.resource_unit
     where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
       and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
       and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
       and r.state = 'held'
     order by h.allocation_id
  loop
    v_allocation_count := v_allocation_count + 1;
    perform private.move_route_allocation_units(
      p_workspace_id, v_allocation.allocation_id,
      'permit-consume:' || p_permit_id::text || ':' || v_allocation.allocation_id::text,
      'allocated_to_nodes', 'attempt_in_flight', v_allocation.upper_units,
      v_attempt.request_proof_digest
    );
  end loop;
  if v_allocation_count < 1 then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  update private.execution_send_permits set state = 'consumed', consumed_at = v_now
   where workspace_id = p_workspace_id and permit_id = p_permit_id and state = 'issued';
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  update private.execution_attempts set settlement_state = 'reserved', updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and dispatch_state = 'send_permitted' and settlement_state = 'unstarted';
  if not found then raise exception 'EXECUTION_ATTEMPT_STATE_CHANGED' using errcode = '40001'; end if;

  insert into private.execution_permit_events(workspace_id,permit_id,attempt_id,state)
  values (p_workspace_id,p_permit_id,p_attempt_id,'consumed');
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'permit_consumed','send_permitted','none','reserved');

  return jsonb_build_object('schemaVersion',1,'outcome','consumed',
    'consumedAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

-- Accept either exact-payload or verified future-input calibrated fit at the one-send boundary.
create or replace function private.issue_execution_send_permit_with_endpoint(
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
  v_decision public.route_decisions%rowtype;
  v_baseline jsonb;
  v_route_cost jsonb;
  v_route_fit_evidence jsonb;
  v_effective_binding jsonb;
  v_node jsonb;
  v_option_id text;
  v_future_bound jsonb;
  v_future_route boolean := false;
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
  if v_binding.binding_body->>'mode'='work' and v_binding.binding_body->>'lane'='raw' then
    select d.* into v_decision from public.route_decisions d
     where d.workspace_id=p_workspace_id and d.route_decision_id=v_binding.route_decision_id
       and d.run_id=v_attempt.run_id and d.lane_id=v_attempt.lane_id
       and d.stage_generation=v_attempt.stage_generation for share;
    v_baseline := v_decision.decision_input->'baselineContract';
    v_route_cost := v_decision.decision_input->'costEnvelope';
    v_route_fit_evidence := v_decision.decision_input->'tokenFitEvidence';
    v_effective_binding := v_decision.decision_input->'effectiveRouteBinding';
    select n.bound_node into v_node from public.route_bound_nodes n
     where n.workspace_id=p_workspace_id and n.route_binding_id=v_binding.route_binding_id
       and n.run_id=v_attempt.run_id and n.lane_id=v_attempt.lane_id
       and n.stage_generation=v_attempt.stage_generation and n.node_id=v_fit.request_proof_body->>'nodeId';
    if not found or v_decision.decision_kind<>'baseline' or v_decision.status<>'selected'
       or v_decision.mode<>'work' or v_decision.lane_kind<>'raw' or v_decision.plan_digest is not null
       or v_decision.route_decision_digest is distinct from v_binding.route_decision_digest
       or v_fit.request_proof_body->>'workspaceId' is distinct from p_workspace_id::text
       or v_fit.request_proof_body->>'attemptId' is distinct from p_attempt_id::text
       or v_fit.request_proof_body->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or v_decision.baseline_contract_digest is distinct from v_baseline->>'digest'
       or v_baseline->>'digest' is distinct from v_binding.binding_body->>'baselineContractDigest'
       or v_baseline->>'runId' is distinct from v_attempt.run_id::text
       or v_baseline->>'laneId' is distinct from v_attempt.lane_id::text
       or v_baseline->>'stageGeneration' is distinct from v_attempt.stage_generation::text
       or v_node is distinct from v_baseline->'boundNode'
       or v_node->>'nodeId' is distinct from v_fit.request_proof_body->>'nodeId'
       or v_node->>'deploymentRevisionId' is distinct from v_fit.request_proof_body->>'deploymentRevisionId'
       or v_node->>'adapterRevision' is distinct from v_fit.request_proof_body->>'adapterRevision'
       or v_node->>'credentialEpoch' is distinct from v_fit.request_proof_body->>'credentialEpoch'
       or v_node->>'grantRef' is distinct from v_baseline#>>'{routeAuthority,bindingId}'
       or v_route_cost->>'digest' is distinct from v_decision.decision_input->>'routeCostEnvelopeDigest'
       or v_route_cost->>'digest' is distinct from v_baseline->>'routeCostEvidenceDigest'
       or v_route_cost->>'effectiveRouteBindingDigest' is distinct from v_decision.decision_input->>'effectiveRouteBindingDigest'
       or v_effective_binding->>'id' is distinct from v_baseline#>>'{routeAuthority,bindingId}'
       or v_effective_binding->>'deploymentRevisionId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,deploymentRevisionId}'
       or v_effective_binding->>'endpointConfigId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,endpointConfigId}'
       or v_effective_binding->>'upstreamRouteId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,upstreamRouteId}'
       or v_effective_binding->>'effectiveRegionScope' is distinct from v_baseline#>>'{routeAuthority,routeBinding,effectiveRegionScope}'
       or v_effective_binding->>'payerRef' is distinct from v_baseline#>>'{routeAuthority,routeBinding,payerRef}'
       or v_effective_binding->>'tariffRevisionId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,tariffRevisionId}'
       or v_effective_binding->>'credentialHandleId' is distinct from v_baseline#>>'{routeAuthority,credentialHandle,id}'
       or v_effective_binding->>'credentialEpoch' is distinct from v_baseline#>>'{routeAuthority,credentialHandle,epoch}'
       or v_effective_binding->>'configDigest' is distinct from v_baseline#>>'{routeAuthority,routeBinding,configDigest}'
       or v_effective_binding->>'policyRevisionId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,policyRevisionId}'
       or v_effective_binding->>'dataPolicyDigest' is distinct from v_baseline#>>'{routeAuthority,routeBinding,dataPolicyDigest}'
       or v_route_fit_evidence->>'digest' is distinct from v_decision.decision_input->>'tokenFitEvidenceDigest'
       or v_route_fit_evidence->>'digest' is distinct from v_route_cost->>'tokenFitEvidenceDigest'
       or v_route_fit_evidence->>'requestPayloadDigest' is distinct from v_fit.request_proof_body->>'requestPayloadDigest'
       or v_route_fit_evidence->>'inputTokenUpperBound' is distinct from v_fit.request_proof_body->>'inputTokenUpperBound'
       or v_route_fit_evidence->>'reservedOutputTokens' is distinct from v_fit.request_proof_body->>'reservedOutputTokens'
       or v_route_fit_evidence->>'contextWindowTokens' is distinct from v_fit.request_proof_body->>'contextWindowTokens'
       or v_route_fit_evidence->>'profileDigest' is distinct from v_fit.profile_digest
       or (v_route_cost->>'validUntilUtc')::timestamptz <= clock_timestamp()
       or (v_route_fit_evidence->>'validUntilUtc')::timestamptz <= clock_timestamp()
       or (v_route_cost->>'dispatchMustFinishByUtc')::timestamptz <= clock_timestamp()
       or v_attempt.deadline_at > (v_route_cost->>'dispatchMustFinishByUtc')::timestamptz
       or v_attempt.deadline_at > (v_route_cost->>'validUntilUtc')::timestamptz
       or v_attempt.deadline_at > (v_route_fit_evidence->>'validUntilUtc')::timestamptz then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
    return private.issue_execution_send_permit_with_execution_fit_v2(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id,p_request_proof_digest);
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
    if v_request ? 'futureInputBoundDigest' then
      v_future_route := true;
      select fit.value into v_route_fit
        from jsonb_array_elements(v_selection.calibrated_search_input->'tokenFitEvidence') fit(value)
       where fit.value->>'nodeId' = v_request->>'nodeId'
         and fit.value->>'routeRevision' = v_request->>'routeRevision'
         and fit.value->>'adapterRevision' = v_request->>'adapterRevision'
         and fit.value->>'deploymentRevisionId' = v_request->>'deploymentRevisionId'
         and fit.value->>'futureInputBoundDigest' = v_request->>'futureInputBoundDigest'
         and fit.value->>'profileDigest' = v_request->>'profileDigest';
      select bound.value->'bound' into v_future_bound
        from jsonb_array_elements(v_selection.calibrated_search_input->'routeInput'->'futureInputBounds') bound(value)
       where bound.value->>'nodeId' = v_request->>'nodeId';
    else
    select fit.value into v_route_fit
      from jsonb_array_elements(v_selection.calibrated_search_input->'tokenFitEvidence') fit(value)
     where fit.value->>'nodeId' = v_request->>'nodeId'
       and fit.value->>'routeRevision' = v_request->>'routeRevision'
       and fit.value->>'adapterRevision' = v_request->>'adapterRevision'
       and fit.value->>'deploymentRevisionId' = v_request->>'deploymentRevisionId'
       and fit.value->>'requestPayloadDigest' = v_request->>'requestPayloadDigest'
       and fit.value->>'profileDigest' = v_request->>'profileDigest';
    end if;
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
     or (case when v_future_route then
       not private.verify_future_input_token_fit_v1(p_workspace_id, v_route_fit, v_future_bound,
         v_request, v_fit.request_proof_body, v_fit.evidence_body, v_fit.profile_body)
       else (v_request->>'requestPayloadDigest' is distinct from v_fit.request_proof_body->>'requestPayloadDigest'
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
         or v_route_fit->>'contextTokenLimit' is distinct from v_fit.request_proof_body->>'contextWindowTokens') end)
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

commit;
