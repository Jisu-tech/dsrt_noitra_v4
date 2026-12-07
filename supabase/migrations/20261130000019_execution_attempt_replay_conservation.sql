-- Replay validation compares movement net totals, so free-lane net movement is
-- negative consumed usage after the initial allocation transfer out and unused
-- units return. Compare against -actual rather than unused units.
begin;
set local role noitra_rpc_owner;
do $migration$
declare
  v_definition text := pg_get_functiondef(
    'private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)'::regprocedure
  );
  v_old text := 'or v_free <> v_unused or v_consumed <> v_actual or v_released <> 0';
begin
  if position(v_old in v_definition) = 0 then
    raise exception 'EXPECTED_ATTEMPT_SETTLEMENT_REPLAY_CONSERVATION_CHECK_NOT_FOUND';
  end if;
  v_definition := replace(v_definition, v_old,
    'or v_free <> -v_actual or v_consumed <> v_actual or v_released <> 0');
  execute v_definition;
end
$migration$;
reset role;
commit;
