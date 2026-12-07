-- Remove PostgreSQL's default PUBLIC EXECUTE from private functions. The
-- existing migrations revoke grants before transferring function ownership,
-- which leaves the default PUBLIC ACL intact for functions owned by a different
-- role. Run in one transaction so SET LOCAL ROLE applies to the grant repair.
begin;

set local role noitra_rpc_owner;

do $$
declare
  v_function record;
begin
  for v_function in
    select p.oid::regprocedure as signature
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'private'
       and p.proowner = (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user)
  loop
    execute pg_catalog.format('revoke execute on function %s from public', v_function.signature);
  end loop;
end
$$;

alter default privileges for role noitra_rpc_owner revoke execute on functions from public;

-- Restore only the worker RPCs used by the current worker plus its explicitly
-- declared queue/reader/recovery contracts. Lower-level route persistence stays
-- private to the definer; the worker receives only the atomic selection command.
grant execute on function private.begin_intake_upload(uuid,uuid,uuid,text,uuid,bigint) to noitra_worker;
grant execute on function private.claim_execution_node_job(uuid,integer) to noitra_worker;
grant execute on function private.claim_intake_scan_job(uuid,integer) to noitra_worker;
grant execute on function private.claim_intake_storage_deletion(uuid) to noitra_worker;
grant execute on function private.claim_prepared_intake_upload(uuid) to noitra_worker;
grant execute on function private.commit_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) to noitra_worker;
grant execute on function private.complete_fixture_job(uuid,uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.complete_execution_node_job(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.complete_intake_storage_deletion(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.fail_intake_scan_job(uuid,uuid,uuid,bigint,text,boolean) to noitra_worker;
grant execute on function private.fail_intake_storage_deletion(uuid,uuid,uuid,bigint,text) to noitra_worker;
grant execute on function private.fail_intake_upload_recovery(uuid,uuid,uuid,uuid,uuid,bigint,text,boolean) to noitra_worker;
grant execute on function private.prepare_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint,bigint,text) to noitra_worker;
grant execute on function private.read_evaluation_gate_policy(text,text) to noitra_worker;
grant execute on function private.read_execution_byok_authority_source(uuid,uuid,uuid,bigint,uuid) to noitra_worker;
grant execute on function private.read_execution_managed_grant_authority_source(uuid,uuid,uuid,bigint,uuid) to noitra_worker;
grant execute on function private.read_execution_node_job(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.read_routing_quote_authority(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.read_routing_task_evidence(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.recover_expired_execution_node_job(integer) to noitra_worker;
grant execute on function private.record_intake_scan_result(uuid,uuid,uuid,bigint,jsonb) to noitra_worker;
grant execute on function private.renew_execution_node_job(uuid,uuid,uuid,bigint,integer) to noitra_worker;
grant execute on function private.renew_intake_scan_job(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.renew_intake_storage_deletion(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.renew_intake_upload(uuid,uuid,uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.persist_route_selection(uuid,uuid,uuid,bigint,jsonb,jsonb) to noitra_worker;
grant execute on function private.schedule_assessment_pipeline(uuid,uuid,uuid,uuid,bigint) to noitra_worker;

-- Restore web calls only for the signed-in application routes. The legacy
-- unsealed admission RPC is intentionally not granted to the web role.
grant execute on function private.cancel_fixture_run(uuid,uuid,uuid) to noitra_web;
grant execute on function private.create_intake_attachment(uuid,uuid,text,text,text,text,bigint,text) to noitra_web;
grant execute on function private.create_work_quote(uuid,uuid,jsonb,text,text) to noitra_web;
grant execute on function private.create_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) to noitra_web;
grant execute on function private.find_submission(uuid,uuid,text) to noitra_web;
grant execute on function private.get_entry(uuid,uuid) to noitra_web;
grant execute on function private.get_run(uuid,uuid,uuid) to noitra_web;
grant execute on function private.list_recent_runs(uuid,uuid,integer) to noitra_web;
grant execute on function private.list_workspaces(uuid) to noitra_web;

-- Management RPCs are restored only to the dedicated operator role.
grant execute on function private.issue_managed_pool_grant(uuid,uuid,uuid,text,uuid,text,text[],text[],text,timestamptz,timestamptz,text,uuid) to noitra_registry_operator;
grant execute on function private.revoke_managed_pool_grant(uuid,bigint,text,uuid) to noitra_registry_operator;
grant execute on function private.set_registry_route_control(uuid,bigint,text,text,uuid) to noitra_registry_operator;
grant execute on function private.publish_byok_effective_route_binding(uuid,jsonb,bytea) to noitra_registry_operator;
grant execute on function private.publish_evaluation_verifier_revision(text,text,uuid,text) to noitra_registry_operator;
grant execute on function private.publish_evaluation_gate_policy(jsonb,bytea,text,uuid,text) to noitra_registry_operator;

reset role;

-- Functions created by later migrations under the migration role must not regain
-- the default PUBLIC execute privilege.
alter default privileges for role postgres revoke execute on functions from public;

do $$
declare
  v_function record;
begin
  for v_function in
    select p.oid::regprocedure as signature
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'private'
       and p.proowner = (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user)
  loop
    execute pg_catalog.format('revoke execute on function %s from public', v_function.signature);
  end loop;
end
$$;

do $$
declare
  v_public_execute boolean;
  v_default_public boolean;
begin
  select exists (
    select 1
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
     where n.nspname = 'private' and acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
  ) into v_public_execute;
  if v_public_execute then raise exception 'PRIVATE_RPC_PUBLIC_EXECUTE_REMAINS'; end if;

  if exists (
    select 1 from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'private'
      and (pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
        or pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  ) then raise exception 'PRIVATE_RPC_UNTRUSTED_ROLE_EXECUTE_REMAINS'; end if;

  if not pg_catalog.has_function_privilege('noitra_worker',
       'private.persist_route_selection(uuid,uuid,uuid,bigint,jsonb,jsonb)'::regprocedure, 'EXECUTE')
     or pg_catalog.has_function_privilege('noitra_worker',
       'private.persist_route_decision(uuid,uuid,uuid,bigint,jsonb)'::regprocedure, 'EXECUTE')
     or pg_catalog.has_function_privilege('noitra_worker',
       'private.persist_route_binding(uuid,uuid,uuid,bigint,jsonb)'::regprocedure, 'EXECUTE')
     or pg_catalog.has_function_privilege('noitra_web',
       'private.persist_route_selection(uuid,uuid,uuid,bigint,jsonb,jsonb)'::regprocedure, 'EXECUTE') then
    raise exception 'ROUTE_RPC_ROLE_BOUNDARY_INVALID';
  end if;

  select exists (
    select 1
      from pg_catalog.pg_default_acl d
      cross join lateral pg_catalog.aclexplode(d.defaclacl) acl
     where d.defaclobjtype = 'f' and d.defaclnamespace = 0
       and d.defaclrole in (
         (select oid from pg_catalog.pg_roles where rolname = 'postgres'),
         (select oid from pg_catalog.pg_roles where rolname = 'noitra_rpc_owner')
       )
       and acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
  ) into v_default_public;
  if v_default_public then raise exception 'PRIVATE_RPC_DEFAULT_PUBLIC_EXECUTE_REMAINS'; end if;
end
$$;

commit;
