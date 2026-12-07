-- Qualify the allocation-side resource column in the settlement completeness
-- check. Both joined ledgers expose resource_unit, so the previous unqualified
-- GROUP BY failed at runtime before any resource movement could occur.
begin;
set local role noitra_rpc_owner;
do $migration$
declare
  v_definition text := pg_get_functiondef(
    'private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)'::regprocedure
  );
  v_select text := 'select resource_unit from public.route_bound_node_allocations a';
  v_group text := 'group by resource_unit having count(*) <> 1';
begin
  if position(v_select in v_definition) = 0 or position(v_group in v_definition) = 0 then
    raise exception 'EXPECTED_ATTEMPT_SETTLEMENT_ALLOCATION_CHECK_NOT_FOUND';
  end if;
  v_definition := replace(v_definition, v_select,
    'select a.resource_unit from public.route_bound_node_allocations a');
  v_definition := replace(v_definition, v_group,
    'group by a.resource_unit having count(*) <> 1');
  execute v_definition;
end
$migration$;
reset role;
commit;
