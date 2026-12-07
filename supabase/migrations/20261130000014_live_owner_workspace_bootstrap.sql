-- Give a newly confirmed live-profile account a workspace owner context for
-- identity review and BYOK setup without provisioning usage or execution rights.
begin;

grant select, insert on public.workspaces, public.memberships to noitra_rpc_owner;

create function private.create_first_owner_workspace_live_v1(p_actor_id uuid, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_name text;
begin
  v_name := nullif(btrim(p_name), '');
  if p_actor_id is null or v_name is null or length(v_name) < 2 or length(v_name) > 120
    or v_name ~ '[[:cntrl:]]' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('noitra-first-workspace:' || p_actor_id::text, 0));
  if exists (select 1 from public.memberships m where m.user_id = p_actor_id and m.state = 'active') then
    raise exception 'WORKSPACE_ALREADY_ASSIGNED' using errcode = 'P0001';
  end if;

  v_workspace_id := extensions.gen_random_uuid();
  insert into public.workspaces(id, name) values (v_workspace_id, v_name);
  insert into public.memberships(workspace_id, user_id, role, state)
    values (v_workspace_id, p_actor_id, 'owner', 'active');

  return pg_catalog.jsonb_build_object(
    'schemaVersion', 1, 'workspaceId', v_workspace_id, 'workspaceLabel', v_name);
end
$$;

alter function private.create_first_owner_workspace_live_v1(uuid, text) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.create_first_owner_workspace_live_v1(uuid, text)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.create_first_owner_workspace_live_v1(uuid, text) to noitra_web;
reset role;

commit;
