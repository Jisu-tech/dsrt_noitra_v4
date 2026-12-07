begin;

do $$
begin
  if to_regclass('private.demo_model_execution_runs') is null
     or to_regprocedure('vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)') is null
     or not exists (select 1 from pg_catalog.pg_roles
       where rolname = 'noitra_rpc_owner' and not rolcanlogin and rolbypassrls) then
    raise exception 'DEMO_VAULT_GRANT_PREREQUISITES_UNAVAILABLE';
  end if;
end
$$;

-- The demo RPC owner needs the private run table for its actor/run-token checks
-- and Vault access for the already-authorized credential handle. Keep the
-- table's RLS-enabled ownership and grant the decrypt primitive only to this
-- non-login SECURITY DEFINER principal.
revoke execute on function vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_web_login, noitra_worker_login;
grant execute on function vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)
  to noitra_rpc_owner;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'private' and c.relname = 'demo_model_execution_runs'
      and pg_catalog.pg_get_userbyid(c.relowner) = 'noitra_rpc_owner'
      and c.relrowsecurity
  ) then
    raise exception 'DEMO_RUN_TABLE_OWNER_POSTCONDITION_FAILED';
  end if;
  if not has_function_privilege('noitra_rpc_owner',
       'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'EXECUTE')
     or has_function_privilege('noitra_web',
       'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'EXECUTE')
     or has_function_privilege('noitra_web_login',
       'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'EXECUTE')
     or has_function_privilege('noitra_worker',
       'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'EXECUTE')
     or has_function_privilege('noitra_worker_login',
       'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'EXECUTE')
     or has_function_privilege('anon',
       'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'EXECUTE')
     or has_function_privilege('authenticated',
       'vault._crypto_aead_det_decrypt(bytea,bytea,bigint,bytea,bytea)', 'EXECUTE') then
    raise exception 'DEMO_VAULT_DECRYPT_GRANT_POSTCONDITION_FAILED';
  end if;
  if has_table_privilege('noitra_web', 'private.demo_model_execution_runs', 'SELECT')
     or has_table_privilege('noitra_web', 'private.demo_model_execution_runs', 'INSERT')
     or has_table_privilege('noitra_worker', 'private.demo_model_execution_runs', 'SELECT')
     or has_table_privilege('noitra_worker', 'private.demo_model_execution_runs', 'INSERT') then
    raise exception 'DEMO_EXECUTION_DIRECT_SERVICE_ACCESS_FORBIDDEN';
  end if;
end
$$;

insert into supabase_migrations.schema_migrations(version, statements, name)
values ('20261207000011', null, 'demo_vault_decrypt_scope');

commit;
