-- Permit one reviewed, source-linked structured answer representation while
-- preserving the immutable candidate bytes and all existing release checks.
begin;

grant select on private.execution_attempts, private.evaluation_assessment_records,
  private.evaluation_gate_policy_revisions, private.evaluation_gate_requirements,
  private.evaluation_gate_receipts, private.evaluation_predicate_configs,
  private.plan_decisions, private.plan_candidates, private.plan_node_specs,
  private.planning_recipe_step_revisions, private.planning_recipe_step_output_schemas,
  private.planning_schema_revisions to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.extractive_answer_publication_authorized_v1(
  p_workspace_id uuid, p_attempt_id uuid, p_evaluation_id uuid,
  p_content_digest text, p_candidate_manifest jsonb
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_source jsonb;
  v_plan jsonb;
  v_input jsonb;
  v_result jsonb;
  v_policy private.evaluation_gate_policy_revisions%rowtype;
  v_schema_digest text;
  v_candidate private.plan_candidates%rowtype;
  v_definition jsonb;
  v_count integer;
begin
  if p_workspace_id is null or p_attempt_id is null or p_evaluation_id is null
     or coalesce(p_content_digest,'') !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_candidate_manifest) is distinct from 'object'
     or p_candidate_manifest->'body'->>'declaredMediaType' is distinct from 'application/json'
     or p_candidate_manifest->'body'->'schemaValidation'->>'verdict' is distinct from 'pass'
     or p_candidate_manifest->'body'->'schemaValidation'->>'validatedContentSha256' is distinct from p_content_digest
     or p_candidate_manifest->'body'->'schemaValidation'->>'validatorRevision' is distinct from 'noitra-ajv-draft07-8.20.0-v2' then
    return false;
  end if;
  v_schema_digest := p_candidate_manifest->'body'->'schemaValidation'->>'schemaDigest';
  if coalesce(v_schema_digest,'') !~ '^[0-9a-f]{64}$' then return false; end if;

  v_source := private.read_evaluation_deliverable_sources_v1(p_workspace_id,p_attempt_id,p_evaluation_id);
  if jsonb_typeof(v_source) is distinct from 'object' then return false; end if;
  v_plan := v_source->'planCandidate';
  v_input := v_source->'evaluationInput';
  v_result := v_source->'evaluationResult';
  if jsonb_typeof(v_plan->'body'->'nodes') is distinct from 'array'
     or jsonb_typeof(v_input->'gates') is distinct from 'array'
     or jsonb_typeof(v_input->'receipts') is distinct from 'array'
     or jsonb_typeof(v_result->'gateResults') is distinct from 'array'
     or v_result->>'overall' is distinct from 'all_pass' then return false; end if;

  select pc.* into v_candidate
    from private.plan_candidates pc
   where pc.candidate_digest=v_plan->>'digest'
     and pc.candidate_body=v_plan->'body'
     and pc.workspace_id=p_workspace_id;
  if not found then return false; end if;

  select count(*)::integer into v_count
    from jsonb_array_elements(v_plan->'body'->'nodes') node(value)
    cross join lateral jsonb_array_elements(node.value->'outputs') output(value)
   where node.value->>'kind'='generate'
     and output.value->>'port'='answer'
     and output.value->>'schemaRef'='schema.answer.extractive.v1';
  if v_count <> 1 or exists (
    select 1 from jsonb_array_elements(v_plan->'body'->'nodes') node(value)
    where node.value->>'kind'='generate'
      and exists (select 1 from jsonb_array_elements(node.value->'outputs') output(value)
        where output.value->>'schemaRef'='schema.answer.extractive.v1')
      and jsonb_array_length(node.value->'outputs')<>1
  ) then return false; end if;

  if not exists (
    select 1 from private.plan_node_specs ns
    join private.planning_recipe_step_revisions step on step.recipe_revision_id=v_candidate.recipe_revision_id
      and step.step_ref=ns.recipe_step_ref and step.step_kind='generate'
    join private.planning_recipe_step_output_schemas os on os.recipe_revision_id=step.recipe_revision_id
      and os.step_ref=step.step_ref and os.port='answer'
    join private.planning_schema_revisions sr on sr.schema_revision_id=os.schema_revision_id
      and sr.schema_ref='schema.answer.extractive.v1' and sr.digest=v_schema_digest
      and sr.approval_state='approved'
    where ns.workspace_id=v_candidate.workspace_id and ns.candidate_id=v_candidate.candidate_id
      and exists (select 1 from jsonb_array_elements(v_plan->'body'->'nodes') node(value)
        where node.value->>'id'=ns.node_id and node.value->>'kind'='generate'
          and node.value->>'recipeStepRef'=ns.recipe_step_ref
          and node.value->'outputs'->0->>'port'='answer'
          and node.value->'outputs'->0->>'schemaRef'='schema.answer.extractive.v1')
  ) then return false; end if;

  select * into v_policy from private.evaluation_gate_policy_revisions policy
   where policy.evaluation_policy_revision=v_input->>'evaluationPolicyRevision'
     and policy.rubric_digest=v_input->>'rubricDigest';
  if not found or v_policy.policy_digest is distinct from v_plan->'body'->'evaluationProfile'->>'policyDigest'
     or jsonb_typeof(v_policy.policy_body->'definitions') is distinct from 'array' then return false; end if;

  select count(*)::integer into v_count
    from jsonb_array_elements(v_policy.policy_body->'definitions') d(value)
   where d.value->>'classification'='mandatory'
     and d.value->'acceptancePredicate'->>'kind'='source_span_linkage';
  if v_count=0 then return false; end if;

  for v_definition in
    select d.value from jsonb_array_elements(v_policy.policy_body->'definitions') d(value)
     where d.value->>'classification'='mandatory'
       and d.value->'acceptancePredicate'->>'kind'='source_span_linkage'
  loop
    if not exists (
      select 1
        from jsonb_array_elements(v_input->'gates') g(value)
        join jsonb_array_elements(v_input->'receipts') receipt(value)
          on receipt.value->'body'->>'gateId'=g.value->>'gateId'
        join jsonb_array_elements(v_result->'gateResults') result(value)
          on result.value->>'gateId'=g.value->>'gateId'
        join private.evaluation_predicate_configs config
          on config.config_digest=v_definition->'acceptancePredicate'->>'configDigest'
       where g.value->>'gateId'=v_definition->>'gateId'
         and g.value->>'mandatory'='true' and g.value->>'applicability'='applicable'
         and g.value->>'targetArtifactDigest'=p_content_digest
         and receipt.value->'body'->>'verdict'='pass'
         and receipt.value->'body'->>'targetArtifactDigest'=p_content_digest
         and result.value->>'verdict'='pass'
         and result.value->>'receiptDigest'=receipt.value->>'digest'
         and config.predicate_kind='source_span_linkage'
         and config.predicate_revision=v_definition->'acceptancePredicate'->>'revision'
         and config.config_body->>'candidateFormat'='noitra.extractive-answer.v1'
         and config.config_body->>'requireEveryClaimLinked'='true'
    ) then return false; end if;
  end loop;
  return true;
end
$$;

alter function private.extractive_answer_publication_authorized_v1(uuid,uuid,uuid,text,jsonb) owner to noitra_rpc_owner;
revoke all on function private.extractive_answer_publication_authorized_v1(uuid,uuid,uuid,text,jsonb)
  from public,anon,authenticated,noitra_web,noitra_worker;

do $migration$
declare
  v_definition text;
  v_old text := $old$or v_attempt.candidate_manifest->'body'->>'declaredMediaType' <> 'text/plain'$old$;
  v_new text := $new$or (v_attempt.candidate_manifest->'body'->>'declaredMediaType' <> 'text/plain'
     and (v_attempt.candidate_manifest->'body'->>'declaredMediaType' <> 'application/json'
       or not private.extractive_answer_publication_authorized_v1(
         p_workspace_id,p_attempt_id,p_evaluation_id,v_content_digest,v_attempt.candidate_manifest)))$new$;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)'::regprocedure);
  if (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old) <> 1 then
    raise exception 'EXTRACTIVE_PUBLICATION_PATCH_TARGET_MISMATCH';
  end if;
  execute replace(v_definition,v_old,v_new);
end
$migration$;

reset role;
commit;
