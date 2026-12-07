-- Allow the already-constrained plan-free baseline guard for Work and War Soul Raw.
-- Every stored mode must agree across route decision, decision input, contract and binding.
begin;
set local role noitra_rpc_owner;
do $migration$
declare
  v_definition text;
  v_updated text;
begin
  v_definition := pg_catalog.pg_get_functiondef('private.validate_route_binding_publication()'::regprocedure);
  v_updated := replace(v_definition,
    $old$v_decision.mode <> 'work'$old$,
    $new$v_decision.mode not in ('work','war_soul')$new$);
  if v_updated = v_definition or position('v_decision.mode not in (''work'',''war_soul'')' in v_updated)=0 then
    raise exception 'WAR_SOUL_BINDING_GUARD_MODE_SOURCE_MISMATCH' using errcode='55000';
  end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$v_decision.decision_input->>'mode' is distinct from 'work'$old$,
    $new$v_decision.decision_input->>'mode' is distinct from v_decision.mode
       or v_decision.decision_input#>>'{baselineContract,mode}' is distinct from v_decision.mode$new$);
  if v_updated = v_definition then
    raise exception 'WAR_SOUL_BINDING_GUARD_INPUT_MODE_SOURCE_MISMATCH' using errcode='55000';
  end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$new.binding_body->>'mode' is distinct from 'work'$old$,
    $new$new.binding_body->>'mode' is distinct from v_decision.mode$new$);
  if v_updated = v_definition then
    raise exception 'WAR_SOUL_BINDING_GUARD_BINDING_MODE_SOURCE_MISMATCH' using errcode='55000';
  end if;
  execute v_updated;

  v_definition := pg_catalog.pg_get_functiondef('private.guard_route_binding_data_class_evidence_v1()'::regprocedure);
  v_updated := replace(v_definition,
    $old$v_decision.mode <> 'work'$old$,
    $new$v_decision.mode not in ('work','war_soul')$new$);
  if v_updated = v_definition or position('v_decision.mode not in (''work'',''war_soul'')' in v_updated)=0 then
    raise exception 'WAR_SOUL_CLASSIFICATION_GUARD_MODE_SOURCE_MISMATCH' using errcode='55000';
  end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$v_decision.baseline_contract_digest is null$old$,
    $new$v_decision.baseline_contract_digest is null
       or v_decision.decision_input#>>'{baselineContract,mode}' is distinct from v_decision.mode$new$);
  if v_updated = v_definition then
    raise exception 'WAR_SOUL_CLASSIFICATION_GUARD_CONTRACT_MODE_SOURCE_MISMATCH' using errcode='55000';
  end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$new.binding_body->>'mode' is distinct from 'work'$old$,
    $new$new.binding_body->>'mode' is distinct from v_decision.mode$new$);
  if v_updated = v_definition then
    raise exception 'WAR_SOUL_CLASSIFICATION_GUARD_BINDING_MODE_SOURCE_MISMATCH' using errcode='55000';
  end if;
  execute v_updated;
end
$migration$;
reset role;
commit;