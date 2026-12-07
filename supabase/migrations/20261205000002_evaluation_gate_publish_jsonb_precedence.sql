-- Group JSONB text extraction before composing the gate-policy advisory-lock key.
set local role noitra_rpc_owner;
create or replace function private.publish_evaluation_gate_policy(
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
    'evaluation-gate-policy:' || (p_policy_body->>'evaluationPolicyRevision') || ':' || (p_policy_body->>'rubricDigest'), 0));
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
alter function private.publish_evaluation_gate_policy(jsonb,bytea,text,uuid,text) owner to noitra_rpc_owner;
reset role;

