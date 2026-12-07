begin;

do $$
begin
  if to_regclass('private.demo_model_execution_runs') is null
     or not exists (select 1 from pg_catalog.pg_roles where rolname = 'noitra_rpc_owner') then
    raise exception 'DEMO_EXECUTION_TABLE_OWNER_PREREQUISITES_UNAVAILABLE';
  end if;
end
$$;

-- The SECURITY DEFINER admission/finalization RPCs run as noitra_rpc_owner.
-- Owning this RLS-enabled private table lets that internal role enforce the
-- actor/run-token checks in those RPCs without granting table access to web.
alter table private.demo_model_execution_runs owner to noitra_rpc_owner;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'private' and c.relname = 'demo_model_execution_runs'
      and pg_catalog.pg_get_userbyid(c.relowner) = 'noitra_rpc_owner'
      and c.relrowsecurity
  ) then
    raise exception 'DEMO_EXECUTION_TABLE_OWNER_POSTCONDITION_FAILED';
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
values ('20261207000010', null, 'demo_execution_run_table_owner');

commit;
