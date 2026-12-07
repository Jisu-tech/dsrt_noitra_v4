-- Keep the database policy authority aligned with the versioned evaluation
-- contract, which already permits bounded_count predicate declarations.
set local role noitra_rpc_owner;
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
       or v_definition->'acceptancePredicate' ?& array['kind','revision','configDigest'] is not true
       or v_definition->'acceptancePredicate' - array['kind','revision','configDigest']::text[] <> '{}'::jsonb
       or v_definition->'acceptancePredicate'->>'kind' not in ('exact_equality','requirement_predicate','coverage_set','calculation_interval','bounded_count','qualified_rubric')
       or coalesce(v_definition->'acceptancePredicate'->>'revision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or coalesce(v_definition->'acceptancePredicate'->>'configDigest','') !~ '^[0-9a-f]{64}$'
       or jsonb_typeof(v_definition->'resourceLimits') is distinct from 'object'
       or v_definition->'resourceLimits' ?& array['maxWallMs','maxInputBytes','maxOutputBytes','maxAttempts','maxCostMicrosUsd'] is not true
       or v_definition->'resourceLimits' - array['maxWallMs','maxInputBytes','maxOutputBytes','maxAttempts','maxCostMicrosUsd']::text[] <> '{}'::jsonb
       or jsonb_typeof(v_definition->'failureSemantics') is distinct from 'object'
       or v_definition->'failureSemantics' ?& array['missingEvidence','timeout','malformedVerifierResult'] is not true
       or v_definition->'failureSemantics' - array['missingEvidence','timeout','malformedVerifierResult']::text[] <> '{}'::jsonb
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

alter function private.valid_evaluation_gate_policy_body_v1(jsonb) owner to noitra_rpc_owner;
revoke all on function private.valid_evaluation_gate_policy_body_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
reset role;
