-- Enable the registered exact-source-span gate for bounded, typed extractive answers.
-- Configuration and policy remain append-only; this migration only extends validators.
begin;

set local role noitra_rpc_owner;
alter table private.evaluation_predicate_configs
  drop constraint evaluation_predicate_configs_predicate_kind_check;
alter table private.evaluation_predicate_configs
  add constraint evaluation_predicate_configs_predicate_kind_check
  check (predicate_kind in ('exact_equality','coverage_set','calculation_interval','bounded_count','source_span_linkage'));

create or replace function private.valid_evaluation_predicate_config_body_v1(p_body jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_kind text;
  v_ids jsonb;
  v_item text;
  v_previous text;
  v_lower numeric;
  v_upper numeric;
  v_tolerance text;
begin
  if p_body is null or jsonb_typeof(p_body) is distinct from 'object'
     or jsonb_typeof(p_body->'schemaVersion') is distinct from 'number'
     or p_body->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_body->'predicateRevision') is distinct from 'string'
     or coalesce(p_body->>'predicateRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or jsonb_typeof(p_body->'kind') is distinct from 'string' then
    return false;
  end if;
  v_kind := p_body->>'kind';
  if v_kind = 'exact_equality' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','canonicalizationRevision','expectedValueDigest'])
       or p_body - array['schemaVersion','kind','predicateRevision','canonicalizationRevision','expectedValueDigest']::text[] <> '{}'::jsonb
       or jsonb_typeof(p_body->'canonicalizationRevision') is distinct from 'string'
       or jsonb_typeof(p_body->'expectedValueDigest') is distinct from 'string'
       or coalesce(p_body->>'canonicalizationRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or coalesce(p_body->>'expectedValueDigest','') !~ '^[0-9a-f]{64}$' then
      return false;
    end if;
    return true;
  elsif v_kind = 'source_span_linkage' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','candidateFormat','requireEveryClaimLinked'])
       or p_body - array['schemaVersion','kind','predicateRevision','candidateFormat','requireEveryClaimLinked']::text[] <> '{}'::jsonb
       or p_body->>'candidateFormat' not in ('noitra.claims.v1','noitra.extractive-answer.v1')
       or jsonb_typeof(p_body->'requireEveryClaimLinked') is distinct from 'boolean'
       or p_body->>'requireEveryClaimLinked' is distinct from 'true' then
      return false;
    end if;
    return true;  elsif v_kind = 'coverage_set' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','requiredItemIds'])
       or p_body - array['schemaVersion','kind','predicateRevision','requiredItemIds']::text[] <> '{}'::jsonb
       or jsonb_typeof(p_body->'requiredItemIds') is distinct from 'array'
       or jsonb_array_length(p_body->'requiredItemIds') not between 1 and 256 then
      return false;
    end if;
    v_ids := p_body->'requiredItemIds';
  elsif v_kind = 'calculation_interval' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','operation','inputIds','outputUnit','lowerBound','upperBound','tolerance'])
       or p_body - array['schemaVersion','kind','predicateRevision','operation','inputIds','outputUnit','lowerBound','upperBound','tolerance']::text[] <> '{}'::jsonb
       or p_body->>'operation' not in ('sum','difference')
       or jsonb_typeof(p_body->'inputIds') is distinct from 'array'
       or jsonb_array_length(p_body->'inputIds') not between 1 and 256
       or p_body->>'operation' = 'difference' and jsonb_array_length(p_body->'inputIds') <> 2
       or coalesce(p_body->>'outputUnit','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or coalesce(p_body->>'lowerBound','') !~ '^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'
       or coalesce(p_body->>'upperBound','') !~ '^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'
       or coalesce(p_body->>'tolerance','') !~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'
       or p_body->>'lowerBound' = '-0' or p_body->>'upperBound' = '-0' or p_body->>'tolerance' = '-0' then
      return false;
    end if;
    v_lower := (p_body->>'lowerBound')::numeric;
    v_upper := (p_body->>'upperBound')::numeric;
    if v_lower > v_upper then return false; end if;
    v_ids := p_body->'inputIds';
  elsif v_kind = 'bounded_count' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','unit','minimum','maximum'])
       or p_body - array['schemaVersion','kind','predicateRevision','unit','minimum','maximum']::text[] <> '{}'::jsonb
       or jsonb_typeof(p_body->'unit') is distinct from 'string'
       or p_body->>'unit' not in ('utf8_bytes','unicode_scalars')
       or jsonb_typeof(p_body->'minimum') is distinct from 'number'
       or jsonb_typeof(p_body->'maximum') is distinct from 'number'
       or coalesce(p_body->>'minimum','') !~ '^(0|[1-9][0-9]{0,6})$'
       or coalesce(p_body->>'maximum','') !~ '^(0|[1-9][0-9]{0,6})$' then
      return false;
    end if;
    return (p_body->>'minimum')::numeric <= 2097152
      and (p_body->>'maximum')::numeric <= 2097152
      and (p_body->>'minimum')::numeric <= (p_body->>'maximum')::numeric;
  else
    return false;
  end if;

  v_previous := null;
  if exists (select 1 from jsonb_array_elements(v_ids) x(value) where jsonb_typeof(x.value) is distinct from 'string') then
    return false;
  end if;
  for v_item in select jsonb_array_elements_text(v_ids) loop
    if v_item is null or v_item !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or v_previous is not null and v_previous collate "C" >= v_item collate "C" then
      return false;
    end if;
    v_previous := v_item;
  end loop;
  return true;
end
$$;

create or replace function private.validate_evaluation_policy_predicate_configs_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_definition jsonb; v_kind text; v_digest text; v_revision text;
begin
  for v_definition in select d.value from jsonb_array_elements(new.policy_body->'definitions') d(value) loop
    v_kind := v_definition->'acceptancePredicate'->>'kind';
    v_digest := v_definition->'acceptancePredicate'->>'configDigest';
    v_revision := v_definition->'acceptancePredicate'->>'revision';
    if v_kind in ('exact_equality','coverage_set','calculation_interval','bounded_count','source_span_linkage')
       and not exists (select 1 from private.evaluation_predicate_configs c
         where c.config_digest=v_digest and c.predicate_kind=v_kind and c.predicate_revision=v_revision) then
      raise exception 'EVALUATION_PREDICATE_CONFIG_NOT_REGISTERED' using errcode = '23503';
    end if;
  end loop;
  return new;
end
$$;

create or replace function private.valid_evaluation_gate_policy_body_v1(p_body jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_definition jsonb;
  v_limits jsonb;
  v_predicate jsonb;
  v_failure jsonb;
  v_classification text;
begin
  if p_body is null or jsonb_typeof(p_body) is distinct from 'object'
     or p_body ?& array['schemaVersion','evaluationPolicyRevision','rubricDigest','definitions'] is not true
     or p_body - array['schemaVersion','evaluationPolicyRevision','rubricDigest','definitions']::text[] <> '{}'::jsonb
     or p_body->>'schemaVersion' is distinct from '1'
     or coalesce(p_body->>'evaluationPolicyRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or coalesce(p_body->>'rubricDigest','') !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_body->'definitions') is distinct from 'array'
     or jsonb_array_length(p_body->'definitions') not between 1 and 256 then
    return false;
  end if;

  if exists (
    select 1 from (
      select d.value->>'gateId' as gate_id, lag(d.value->>'gateId') over (order by d.ordinality) as prior_gate_id
        from jsonb_array_elements(p_body->'definitions') with ordinality d(value, ordinality)
    ) ordered
    where coalesce(gate_id,'') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or prior_gate_id is not null and prior_gate_id collate "C" >= gate_id collate "C"
  ) then return false; end if;

  for v_definition in select d.value from jsonb_array_elements(p_body->'definitions') d(value) loop
    if jsonb_typeof(v_definition) is distinct from 'object'
       or v_definition ?& array[
         'gateId','gateRevision','obligationIds','targetKind','classification',
         'conditionalActivationPredicateDigest','acceptancePredicate','eligibleVerifierIds',
         'independencePolicyRevision','requiredSourceScopeDigest','resourceLimits','failureSemantics'
       ] is not true
       or v_definition - array[
         'gateId','gateRevision','obligationIds','targetKind','classification',
         'conditionalActivationPredicateDigest','acceptancePredicate','eligibleVerifierIds',
         'independencePolicyRevision','requiredSourceScopeDigest','resourceLimits','failureSemantics'
       ]::text[] <> '{}'::jsonb
       or coalesce(v_definition->>'gateRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or v_definition->>'targetKind' not in ('artifact','deliverable','objective','claim','citation','source_span','calculation','artifact_set')
       or v_definition->>'classification' not in ('mandatory','diagnostic','conditional')
       or v_definition->>'classification' = 'conditional'
       or coalesce(v_definition->>'requiredSourceScopeDigest','') !~ '^[0-9a-f]{64}$'
       or jsonb_typeof(v_definition->'obligationIds') is distinct from 'array'
       or jsonb_array_length(v_definition->'obligationIds') not between 1 and 256
       or exists (
         select 1 from (
           select x.value #>> '{}' as item, lag(x.value #>> '{}') over (order by x.ordinality) as prior_item
             from jsonb_array_elements(v_definition->'obligationIds') with ordinality x(value, ordinality)
         ) ordered_ids
         where coalesce(item,'') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or prior_item is not null and prior_item collate "C" >= item collate "C"
       )
       or jsonb_typeof(v_definition->'eligibleVerifierIds') is distinct from 'array'
       or jsonb_array_length(v_definition->'eligibleVerifierIds') not between 1 and 64
       or exists (
         select 1 from (
           select x.value #>> '{}' as item, lag(x.value #>> '{}') over (order by x.ordinality) as prior_item
             from jsonb_array_elements(v_definition->'eligibleVerifierIds') with ordinality x(value, ordinality)
         ) ordered_verifiers
         where coalesce(item,'') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or prior_item is not null and prior_item collate "C" >= item collate "C"
       )
       or (v_definition->>'classification' = 'conditional') <> (v_definition->'conditionalActivationPredicateDigest' <> 'null'::jsonb)
       or (v_definition->'conditionalActivationPredicateDigest' <> 'null'::jsonb
         and coalesce(v_definition->>'conditionalActivationPredicateDigest','') !~ '^[0-9a-f]{64}$')
       or (v_definition->'independencePolicyRevision' <> 'null'::jsonb
         and coalesce(v_definition->>'independencePolicyRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
       or jsonb_typeof(v_definition->'acceptancePredicate') is distinct from 'object'
       or (v_definition->'acceptancePredicate') ?& array['kind','revision','configDigest'] is not true
       or (v_definition->'acceptancePredicate') - array['kind','revision','configDigest']::text[] <> '{}'::jsonb
       or v_definition->'acceptancePredicate'->>'kind' not in ('exact_equality','requirement_predicate','coverage_set','calculation_interval','bounded_count','source_span_linkage','qualified_rubric')
       or coalesce(v_definition->'acceptancePredicate'->>'revision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or coalesce(v_definition->'acceptancePredicate'->>'configDigest','') !~ '^[0-9a-f]{64}$'
       or jsonb_typeof(v_definition->'resourceLimits') is distinct from 'object'
       or (v_definition->'resourceLimits') ?& array['maxWallMs','maxInputBytes','maxOutputBytes','maxAttempts','maxCostMicrosUsd'] is not true
       or (v_definition->'resourceLimits') - array['maxWallMs','maxInputBytes','maxOutputBytes','maxAttempts','maxCostMicrosUsd']::text[] <> '{}'::jsonb
       or jsonb_typeof(v_definition->'failureSemantics') is distinct from 'object'
       or (v_definition->'failureSemantics') ?& array['missingEvidence','timeout','malformedVerifierResult'] is not true
       or (v_definition->'failureSemantics') - array['missingEvidence','timeout','malformedVerifierResult']::text[] <> '{}'::jsonb
       or v_definition->'failureSemantics'->>'missingEvidence' <> 'insufficient_evidence'
       or v_definition->'failureSemantics'->>'timeout' <> 'insufficient_evidence'
       or v_definition->'failureSemantics'->>'malformedVerifierResult' <> 'insufficient_evidence' then
      return false;
    end if;

    v_limits := v_definition->'resourceLimits';
    if jsonb_typeof(v_limits->'maxWallMs') is distinct from 'number'
       or jsonb_typeof(v_limits->'maxInputBytes') is distinct from 'number'
       or jsonb_typeof(v_limits->'maxOutputBytes') is distinct from 'number'
       or jsonb_typeof(v_limits->'maxAttempts') is distinct from 'number'
       or (v_limits->>'maxWallMs') !~ '^[1-9][0-9]{0,9}$'
       or (v_limits->>'maxInputBytes') !~ '^[1-9][0-9]{0,9}$'
       or (v_limits->>'maxOutputBytes') !~ '^[1-9][0-9]{0,9}$'
       or (v_limits->>'maxAttempts') !~ '^[1-9][0-9]{0,9}$'
       or (v_limits->>'maxWallMs')::numeric > 2147483647
       or (v_limits->>'maxInputBytes')::numeric > 2097152
       or (v_limits->>'maxOutputBytes')::numeric > 2097152
       or (v_limits->>'maxAttempts')::numeric > 2147483647
       or jsonb_typeof(v_limits->'maxCostMicrosUsd') is distinct from 'string'
       or (v_limits->>'maxCostMicrosUsd') !~ '^(0|[1-9][0-9]{0,39})$' then
      return false;
    end if;

    v_predicate := v_definition->'acceptancePredicate';
    v_failure := v_definition->'failureSemantics';
    v_classification := v_definition->>'classification';
    if v_classification not in ('mandatory','diagnostic','conditional')
       or v_predicate is null or v_failure is null then
      return false;
    end if;
  end loop;

  if not exists (
    select 1 from jsonb_array_elements(p_body->'definitions') d(value)
     where d.value->>'classification' in ('mandatory','conditional')
  ) then return false; end if;
  return true;
end
$$;

create or replace function private.bootstrap_evaluation_verifier_job_v1(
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

  if v_manifest->'body'->>'declaredMediaType' = 'application/json'
     and not exists (select 1 from jsonb_array_elements(v_policy_body->'definitions') d(value)
       where d.value->>'classification'='mandatory'
         and d.value->'acceptancePredicate'->>'kind'='source_span_linkage') then
    raise exception 'EVALUATION_STRUCTURED_CANDIDATE_REQUIRES_SOURCE_LINKAGE' using errcode = '23514';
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
       or v_definition->'acceptancePredicate'->>'kind' not in ('exact_equality','bounded_count','source_span_linkage')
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

commit;
