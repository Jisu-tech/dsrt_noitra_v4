-- Match the baseline guard to the contract's subset rule while still requiring
-- canonical class sets and proving every classified input is allowed.
begin;
set local role noitra_rpc_owner;

do $migration$
declare
  v_definition text;
  v_old text := $old$or new.binding_body->'nodes'->0->'requiredDataClasses' is distinct from new.binding_body->'requiredDataClasses' then$old$;
  v_new text := $new$or not private.is_canonical_data_class_set_v1(new.binding_body->'nodes'->0->'requiredDataClasses')
       or exists (select 1 from jsonb_array_elements_text(new.binding_body->'requiredDataClasses') required(value)
                   where not (new.binding_body->'nodes'->0->'requiredDataClasses' ? required.value)) then$new$;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.guard_route_binding_data_class_evidence_v1()'::regprocedure);
  if position(v_old in v_definition) = 0 then
    raise exception 'DATA_CLASS_BASELINE_SUBSET_SOURCE_MISMATCH' using errcode = '55000';
  end if;
  execute replace(v_definition, v_old, v_new);
end
$migration$;

reset role;
commit;
