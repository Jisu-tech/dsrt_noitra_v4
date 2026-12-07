-- Publish verified Raw BYOK candidates for Work or War Soul while preserving
-- exact quote, route, credential, settlement, and current-authority checks.
begin;
set local role noitra_rpc_owner;
do $migration$
declare
  v_definition text;
  v_updated text;
begin
  v_definition := pg_catalog.pg_get_functiondef('private.validate_evaluated_lane_result_publication()'::regprocedure);
  v_updated := replace(v_definition,$old$run.kind='work'$old$,$new$run.kind in ('work','war_soul')$new$);
  if v_updated=v_definition then raise exception 'WAR_SOUL_RAW_GUARD_RUN_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$and node.bound_node->>'grantRef'=quote.pins#>>'{routeAdmissionPins,workRouteSelection,bindingId}'
           and quote.pins#>>'{routeAdmissionPins,workRouteSelection,kind}'='byok_model'
           and quote.pins#>>'{routeAdmissionPins,workRouteSelection,requestedModelId}'
             = new.payload->>'requestedModelId'$old$,
    $new$and ((run.kind='work'
             and node.bound_node->>'grantRef'=quote.pins#>>'{routeAdmissionPins,workRouteSelection,bindingId}'
             and quote.pins#>>'{routeAdmissionPins,workRouteSelection,kind}'='byok_model'
             and quote.pins#>>'{routeAdmissionPins,workRouteSelection,requestedModelId}'=new.payload->>'requestedModelId')
           or (run.kind='war_soul'
             and quote.pins#>>'{routeAdmissionPins,mode}'='war_soul'
             and node.bound_node->>'grantRef'=quote.pins#>>'{routeAuthoritySource,byokSources,0,bindingId}'
             and quote.pins#>>'{routeAuthoritySource,byokSources,0,requestedModelId}'=new.payload->>'requestedModelId'
             and quote.pins#>>'{routeAdmissionPins,baseline,credentialHandleId}'=quote.pins#>>'{routeAuthoritySource,byokSources,0,credentialHandle,id}'
             and quote.pins#>>'{routeAdmissionPins,baseline,credentialEpoch}'=quote.pins#>>'{routeAuthoritySource,byokSources,0,credentialHandle,epoch}'
             and quote.pins#>>'{routeAdmissionPins,baseline,deploymentRevisionId}'=quote.pins#>>'{routeAuthoritySource,byokSources,0,routeBinding,deploymentRevisionId}'))$new$);
  if v_updated=v_definition then raise exception 'WAR_SOUL_RAW_GUARD_QUOTE_ROUTE_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$and binding.binding_body->>'mode'='work' and binding.binding_body->>'lane'='raw'$old$,
    $new$and binding.binding_body->>'mode'=run.kind and binding.binding_body->>'lane'='raw'$new$);
  if v_updated=v_definition then raise exception 'WAR_SOUL_RAW_GUARD_BINDING_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  v_updated := replace(v_definition,
    $old$and decision.decision_kind='baseline' and decision.mode='work' and decision.lane_kind='raw'$old$,
    $new$and decision.decision_kind='baseline' and decision.mode=run.kind and decision.lane_kind='raw'$new$);
  if v_updated=v_definition then raise exception 'WAR_SOUL_RAW_GUARD_DECISION_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  v_definition := v_updated;
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef('private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure);
  v_updated := replace(v_definition,
    $old$v_run.kind<>'work'$old$,
    $new$v_run.kind not in ('work','war_soul')$new$);
  if v_updated=v_definition then raise exception 'WAR_SOUL_RAW_PUBLISHER_MODE_SOURCE_MISMATCH' using errcode='55000'; end if;
  execute v_updated;
end
$migration$;
reset role;
commit;
