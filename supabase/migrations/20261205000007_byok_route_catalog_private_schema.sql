-- Keep the account model snapshot in the private schema and repair the owner route projection.
begin;

set local role noitra_rpc_owner;

do $$
declare
  v_definition text;
  v_legacy_reference boolean;
  v_private_reference boolean;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure
  );
  v_legacy_reference := pg_catalog.strpos(v_definition, 'public.byok_credential_models') > 0;
  v_private_reference := pg_catalog.strpos(v_definition, 'private.byok_credential_models') > 0;
  if v_legacy_reference = v_private_reference then
    raise exception 'BYOK_ROUTE_OPTIONS_LEGACY_QUALIFIER_MISMATCH' using errcode = '55000';
  end if;

  if v_legacy_reference then
    execute pg_catalog.replace(
      v_definition,
      'public.byok_credential_models',
      'private.byok_credential_models'
    );
  end if;

  v_definition := pg_catalog.pg_get_functiondef(
    'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure
  );
  if pg_catalog.strpos(v_definition, 'private.byok_credential_models') = 0
     or pg_catalog.strpos(v_definition, 'public.byok_credential_models') > 0 then
    raise exception 'BYOK_ROUTE_OPTIONS_PRIVATE_QUALIFIER_POSTCHECK_FAILED' using errcode = '55000';
  end if;
end
$$;

commit;
