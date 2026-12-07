-- N4-09 operator-published gate declarations and worker-readable policy pins.
-- Conditional applicability is rejected until its evidence is persisted as a
-- separately verifiable authority input.

create function private.valid_evaluation_gate_policy_body_v1(p_body jsonb)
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
       or v_definition->'acceptancePredicate'->>'kind' not in ('exact_equality','requirement_predicate','coverage_set','calculation_interval','qualified_rubric')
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

create table private.evaluation_verifier_revisions (
  verifier_id text not null check (verifier_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  verifier_revision text not null check (verifier_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  registered_by uuid not null,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (verifier_id, verifier_revision),
  unique (verifier_revision)
);
create trigger evaluation_verifier_revisions_append_only before update or delete
  on private.evaluation_verifier_revisions for each row execute function private.reject_append_only_change();

create table private.evaluation_gate_policy_revisions (
  evaluation_policy_revision text not null check (evaluation_policy_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  rubric_digest text not null check (rubric_digest ~ '^[0-9a-f]{64}$'),
  policy_digest text not null check (policy_digest ~ '^[0-9a-f]{64}$'),
  policy_body jsonb not null check (jsonb_typeof(policy_body) = 'object'
    and octet_length(convert_to(policy_body::text, 'UTF8')) <= 1048576),
  canonical_policy_body bytea not null check (octet_length(canonical_policy_body) between 1 and 1048576),
  published_by uuid not null,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (evaluation_policy_revision, rubric_digest),
  unique (evaluation_policy_revision, rubric_digest, policy_digest),
  check (policy_body->>'schemaVersion' = '1'
    and policy_body->>'evaluationPolicyRevision' = evaluation_policy_revision
    and policy_body->>'rubricDigest' = rubric_digest
    and private.valid_evaluation_gate_policy_body_v1(policy_body)),
  check (convert_from(canonical_policy_body, 'UTF8')::jsonb = policy_body),
  check (encode(extensions.digest(canonical_policy_body, 'sha256'), 'hex') = policy_digest)
);
create trigger evaluation_gate_policy_revisions_append_only before update or delete
  on private.evaluation_gate_policy_revisions for each row execute function private.reject_append_only_change();

create function private.publish_evaluation_verifier_revision(
  p_verifier_id text, p_verifier_revision text, p_actor_id uuid, p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_existing private.evaluation_verifier_revisions%rowtype;
begin
  if p_verifier_id is null or p_verifier_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_verifier_revision is null or p_verifier_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_actor_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_EVALUATION_VERIFIER_REVISION' using errcode = 'P0001';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('evaluation-verifier-revision:' || p_verifier_revision, 0));
  select * into v_existing from private.evaluation_verifier_revisions r where r.verifier_revision = p_verifier_revision;
  if found then
    if v_existing.verifier_id = p_verifier_id and v_existing.registered_by = p_actor_id and v_existing.reason_code = p_reason_code then
      return jsonb_build_object('schemaVersion',1,'verifierId',p_verifier_id,'verifierRevision',p_verifier_revision,'replayed',true);
    end if;
    raise exception 'EVALUATION_VERIFIER_REVISION_CONFLICT' using errcode = 'P0001';
  end if;
  insert into private.evaluation_verifier_revisions(verifier_id,verifier_revision,registered_by,reason_code)
  values (p_verifier_id,p_verifier_revision,p_actor_id,p_reason_code);
  return jsonb_build_object('schemaVersion',1,'verifierId',p_verifier_id,'verifierRevision',p_verifier_revision,'replayed',false);
end
$$;

create function private.publish_evaluation_gate_policy(
  p_policy_body jsonb, p_canonical_policy_body bytea, p_policy_digest text,
  p_actor_id uuid, p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_existing private.evaluation_gate_policy_revisions%rowtype;
  v_definition jsonb;
  v_gate_id text;
  v_verifier_id text;
begin
  if p_policy_body is null or not private.valid_evaluation_gate_policy_body_v1(p_policy_body)
     or p_canonical_policy_body is null
     or convert_from(p_canonical_policy_body,'UTF8')::jsonb is distinct from p_policy_body
     or p_policy_digest is null or p_policy_digest !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(p_canonical_policy_body,'sha256'),'hex') is distinct from p_policy_digest
     or p_actor_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_EVALUATION_GATE_POLICY' using errcode = 'P0001';
  end if;

  for v_definition in select d.value from jsonb_array_elements(p_policy_body->'definitions') d(value) loop
    v_gate_id := v_definition->>'gateId';
    for v_verifier_id in select jsonb_array_elements_text(v_definition->'eligibleVerifierIds') loop
      if not exists (select 1 from private.evaluation_verifier_revisions r
        where r.verifier_id = v_verifier_id) then
        raise exception 'EVALUATION_GATE_VERIFIER_NOT_REGISTERED' using errcode = '23503';
      end if;
    end loop;
  end loop;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'evaluation-gate-policy:' || p_policy_body->>'evaluationPolicyRevision' || ':' || p_policy_body->>'rubricDigest', 0));
  select * into v_existing from private.evaluation_gate_policy_revisions p
   where p.evaluation_policy_revision = p_policy_body->>'evaluationPolicyRevision'
     and p.rubric_digest = p_policy_body->>'rubricDigest';
  if found then
    if v_existing.policy_digest = p_policy_digest and v_existing.policy_body = p_policy_body
       and v_existing.canonical_policy_body = p_canonical_policy_body
       and v_existing.published_by = p_actor_id and v_existing.reason_code = p_reason_code then
      return jsonb_build_object('schemaVersion',1,'evaluationPolicyRevision',v_existing.evaluation_policy_revision,
        'rubricDigest',v_existing.rubric_digest,'policyDigest',v_existing.policy_digest,'replayed',true);
    end if;
    raise exception 'EVALUATION_GATE_POLICY_CONFLICT' using errcode = 'P0001';
  end if;

  insert into private.evaluation_gate_policy_revisions(
    evaluation_policy_revision,rubric_digest,policy_digest,policy_body,canonical_policy_body,published_by,reason_code
  ) values (
    p_policy_body->>'evaluationPolicyRevision',p_policy_body->>'rubricDigest',p_policy_digest,
    p_policy_body,p_canonical_policy_body,p_actor_id,p_reason_code
  );
  return jsonb_build_object('schemaVersion',1,'evaluationPolicyRevision',p_policy_body->>'evaluationPolicyRevision',
    'rubricDigest',p_policy_body->>'rubricDigest','policyDigest',p_policy_digest,'replayed',false);
end
$$;

-- Workers read the immutable declaration through this narrow RPC. The digest is
-- recomputed by the worker from canonical policy JSON before any gate is used.
create function private.read_evaluation_gate_policy(
  p_evaluation_policy_revision text, p_rubric_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_policy private.evaluation_gate_policy_revisions%rowtype;
begin
  if p_evaluation_policy_revision is null
     or p_evaluation_policy_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_rubric_digest is null or p_rubric_digest !~ '^[0-9a-f]{64}$' then
    return null;
  end if;
  select * into v_policy from private.evaluation_gate_policy_revisions p
   where p.evaluation_policy_revision = p_evaluation_policy_revision
     and p.rubric_digest = p_rubric_digest;
  if not found then return null; end if;
  return jsonb_build_object(
    'schemaVersion', 1,
    'evaluationPolicyRevision', v_policy.evaluation_policy_revision,
    'rubricDigest', v_policy.rubric_digest,
    'policyDigest', v_policy.policy_digest,
    'policyBody', v_policy.policy_body,
    'checkedAtUtc', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
end
$$;

create function private.validate_registered_evaluation_gate_policy()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_policy private.evaluation_gate_policy_revisions%rowtype;
  v_gate jsonb;
  v_definition jsonb;
  v_verifier_revision text;
  v_mandatory boolean;
begin
  select * into v_policy from private.evaluation_gate_policy_revisions p
   where p.evaluation_policy_revision = new.evaluation_policy_revision
     and p.rubric_digest = new.rubric_digest;
  if not found then raise exception 'EVALUATION_GATE_POLICY_UNREGISTERED' using errcode = '23503'; end if;
  if jsonb_array_length(new.input_body->'gates') <> jsonb_array_length(v_policy.policy_body->'definitions')
     or new.scope_digest is null then
    raise exception 'EVALUATION_GATE_POLICY_SET_MISMATCH' using errcode = '23514';
  end if;

  for v_gate in select g.value from jsonb_array_elements(new.input_body->'gates') g(value) loop
    select d.value into v_definition from jsonb_array_elements(v_policy.policy_body->'definitions') d(value)
     where d.value->>'gateId' = v_gate->>'gateId';
    if not found or v_definition->>'gateRevision' is distinct from v_gate->>'gateRevision'
       or v_definition->'obligationIds' is distinct from v_gate->'obligationIds'
       or v_definition->>'independencePolicyRevision' is distinct from v_gate->>'independencePolicyRevision'
       or v_definition->>'requiredSourceScopeDigest' is distinct from new.scope_digest
       or (v_definition->>'classification' in ('mandatory','conditional')) is distinct from (v_gate->>'mandatory')::boolean
       or v_gate->>'applicability' is distinct from 'applicable' then
      raise exception 'EVALUATION_GATE_REQUIREMENT_NOT_AUTHORIZED' using errcode = '23514';
    end if;
    v_verifier_revision := v_gate->>'verifierRevision';
    if not exists (
      select 1 from jsonb_array_elements_text(v_definition->'eligibleVerifierIds') eligible(verifier_id)
      join private.evaluation_verifier_revisions r on r.verifier_id = eligible.verifier_id
     where r.verifier_revision = v_verifier_revision
    ) then
      raise exception 'EVALUATION_GATE_VERIFIER_NOT_ELIGIBLE' using errcode = '23514';
    end if;
  end loop;
  return new;
end
$$;
grant execute on function private.validate_registered_evaluation_gate_policy() to noitra_rpc_owner;
set local role noitra_rpc_owner;
create trigger evaluation_assessment_registered_gate_policy before insert
  on private.evaluation_assessment_records for each row
  execute function private.validate_registered_evaluation_gate_policy();
reset role;

alter table private.evaluation_verifier_revisions enable row level security;
alter table private.evaluation_gate_policy_revisions enable row level security;
revoke all on private.evaluation_verifier_revisions, private.evaluation_gate_policy_revisions
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on private.evaluation_verifier_revisions, private.evaluation_gate_policy_revisions to noitra_rpc_owner;

revoke all on function private.valid_evaluation_gate_policy_body_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
revoke all on function private.publish_evaluation_verifier_revision(text,text,uuid,text)
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.publish_evaluation_gate_policy(jsonb,bytea,text,uuid,text)
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.read_evaluation_gate_policy(text,text)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
revoke all on function private.validate_registered_evaluation_gate_policy()
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant execute on function private.publish_evaluation_verifier_revision(text,text,uuid,text)
  to noitra_registry_operator;
grant execute on function private.publish_evaluation_gate_policy(jsonb,bytea,text,uuid,text)
  to noitra_registry_operator;
grant execute on function private.read_evaluation_gate_policy(text,text) to noitra_worker;
alter function private.valid_evaluation_gate_policy_body_v1(jsonb) owner to noitra_rpc_owner;
alter function private.publish_evaluation_verifier_revision(text,text,uuid,text) owner to noitra_rpc_owner;
alter function private.publish_evaluation_gate_policy(jsonb,bytea,text,uuid,text) owner to noitra_rpc_owner;
alter function private.read_evaluation_gate_policy(text,text) owner to noitra_rpc_owner;
alter function private.validate_registered_evaluation_gate_policy() owner to noitra_rpc_owner;
