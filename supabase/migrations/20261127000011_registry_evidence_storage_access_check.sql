begin;

create function private.assert_registry_evidence_storage_access_v1()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rls_enabled boolean;
  v_permissive_browser_policy boolean;
begin
  select c.relrowsecurity,
    exists (
      select 1
      from pg_catalog.pg_policies p
      where p.schemaname = 'storage'
        and p.tablename = 'objects'
        and p.permissive = 'PERMISSIVE'
        and p.roles && array['public', 'anon', 'authenticated']::name[]
    )
  into v_rls_enabled, v_permissive_browser_policy
  from pg_catalog.pg_class c
  where c.oid = pg_catalog.to_regclass('storage.objects');

  if v_rls_enabled is distinct from true or v_permissive_browser_policy is distinct from false then
    raise exception 'REGISTRY_EVIDENCE_STORAGE_ACCESS_POLICY_INVALID' using errcode = 'P0001';
  end if;
  return true;
end
$$;

revoke all on function private.assert_registry_evidence_storage_access_v1()
  from public, anon, authenticated, noitra_web, noitra_registry_operator, noitra_registry_publisher;
grant execute on function private.assert_registry_evidence_storage_access_v1() to noitra_worker;

commit;
