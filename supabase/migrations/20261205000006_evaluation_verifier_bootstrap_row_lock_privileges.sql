-- Permit the verifier-bootstrap security-definer routine to take its existing
-- FOR SHARE locks while keeping table updates restricted to immutable key columns.
begin;

grant update (route_binding_id) on public.route_bindings to noitra_rpc_owner;
grant update (route_decision_id) on public.route_decisions to noitra_rpc_owner;
grant update (candidate_id) on private.plan_candidates to noitra_rpc_owner;
grant update (decision_id) on private.plan_decisions to noitra_rpc_owner;

do $$
begin
  if not has_column_privilege('noitra_rpc_owner','public.route_bindings','route_binding_id','update')
     or not has_column_privilege('noitra_rpc_owner','public.route_decisions','route_decision_id','update')
     or not has_column_privilege('noitra_rpc_owner','private.plan_candidates','candidate_id','update')
     or not has_column_privilege('noitra_rpc_owner','private.plan_decisions','decision_id','update') then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_LOCK_PRIVILEGES_MISSING';
  end if;
end
$$;

commit;
