-- Permit the already source-pinned War Soul Raw baseline through the fenced
-- execution queue, identity reader, and send-permit guards. Soul processing is unchanged.
begin;
set local role noitra_rpc_owner;
do $migration$
declare
  v_definition text;
  v_updated text;
begin
  v_definition := pg_catalog.pg_get_functiondef('private.queue_execution_nodes_from_route_outbox()'::regprocedure);
  v_updated := replace(v_definition,$old$v_decision.mode <> 'work'$old$,$new$v_decision.mode not in ('work','war_soul')$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_EXECUTION_QUEUE_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,$old$v_decision.baseline_contract_digest is null$old$,$new$v_decision.baseline_contract_digest is null
       or v_decision.decision_input#>>'{baselineContract,mode}' is distinct from v_decision.mode$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_EXECUTION_QUEUE_CONTRACT_SOURCE_MISMATCH' using errcode='55000'; end if;
  execute v_updated;

  v_definition := pg_catalog.pg_get_functiondef('private.read_execution_node_job(uuid,uuid,uuid,bigint)'::regprocedure);
  v_updated := replace(v_definition,$old$v_decision.mode <> 'work'$old$,$new$v_decision.mode not in ('work','war_soul')$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_EXECUTION_NODE_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,$old$v_decision.baseline_contract_digest is null$old$,$new$v_decision.baseline_contract_digest is null
       or v_decision.decision_input#>>'{baselineContract,mode}' is distinct from v_decision.mode$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_EXECUTION_NODE_CONTRACT_SOURCE_MISMATCH' using errcode='55000'; end if;
  execute v_updated;

  v_definition := pg_catalog.pg_get_functiondef('private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure);
  v_updated := replace(v_definition,
    $old$if v_binding.binding_body->>'mode'='work' and v_binding.binding_body->>'lane'='raw' then$old$,
    $new$if v_binding.binding_body->>'mode' in ('work','war_soul') and v_binding.binding_body->>'lane'='raw' then$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_SEND_PERMIT_BRANCH_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$or v_decision.mode<>'work' or v_decision.lane_kind<>'raw' or v_decision.plan_digest is not null$old$,
    $new$or v_decision.mode not in ('work','war_soul') or v_decision.mode is distinct from v_binding.binding_body->>'mode'
       or v_baseline->>'mode' is distinct from v_decision.mode or v_decision.lane_kind<>'raw' or v_decision.plan_digest is not null$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_SEND_PERMIT_MODE_BINDING_SOURCE_MISMATCH' using errcode='55000'; end if;
  execute v_updated;

  v_definition := pg_catalog.pg_get_functiondef('private.read_execution_model_identity_source(uuid,uuid,uuid,bigint)'::regprocedure);
  v_updated := replace(v_definition,
    $old$decision.decision_kind='baseline' and decision.mode='work' and decision.lane_kind='raw'$old$,
    $new$decision.decision_kind='baseline' and decision.mode in ('work','war_soul') and decision.lane_kind='raw'$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_MODEL_IDENTITY_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$decision.baseline_contract_digest=decision.decision_input#>>'{baselineContract,digest}'$old$,
    $new$decision.baseline_contract_digest=decision.decision_input#>>'{baselineContract,digest}'
         and decision.decision_input#>>'{baselineContract,mode}'=decision.mode$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_MODEL_IDENTITY_CONTRACT_SOURCE_MISMATCH' using errcode='55000'; end if;
  execute v_updated;

  v_definition := pg_catalog.pg_get_functiondef('private.consume_execution_send_permit(uuid,uuid,uuid,bigint,uuid,uuid,text)'::regprocedure);
  v_updated := replace(v_definition,
    $old$v_decision.mode<>'work' or v_decision.lane_kind<>'raw'$old$,
    $new$v_decision.mode not in ('work','war_soul') or v_decision.mode is distinct from v_binding.binding_body->>'mode'
       or v_decision.decision_input#>>'{baselineContract,mode}' is distinct from v_decision.mode
       or v_decision.lane_kind<>'raw'$new$);
  if v_updated = v_definition then raise exception 'WAR_SOUL_SEND_CONSUME_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  execute v_updated;
end
$migration$;
reset role;
commit;