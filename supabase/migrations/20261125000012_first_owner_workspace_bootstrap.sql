-- Allow one verified account with no memberships to create its first workspace.
-- This provisions fixture-only request quota; it does not create a live policy,
-- provider route, paid budget, credential, or model entitlement.

begin;

create function private.create_first_owner_workspace(p_actor_id uuid, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_name text;
  v_policy_revision text;
  v_payer_ref text;
begin
  v_name := nullif(btrim(p_name), '');
  if p_actor_id is null or v_name is null or length(v_name) < 2 or length(v_name) > 120
    or v_name ~ '[[:cntrl:]]' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('noitra-first-workspace:' || p_actor_id::text, 0));
  if exists (select 1 from public.memberships m where m.user_id = p_actor_id and m.state = 'active') then
    raise exception 'WORKSPACE_ALREADY_ASSIGNED' using errcode = 'P0001';
  end if;

  select p.revision, p.policy->>'fixturePayerRef'
    into v_policy_revision, v_payer_ref
    from public.policy_revisions p
   where p.revision = 'local-fixture-v1'
     and p.state = 'approved'
     and p.policy->>'profile' = 'fixture'
     and p.policy->>'providerCalls' = 'false';
  if v_policy_revision is null or v_payer_ref is null then
    raise exception 'WORKSPACE_BOOTSTRAP_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_workspace_id := extensions.gen_random_uuid();
  insert into public.workspaces(id, name) values (v_workspace_id, v_name);
  insert into public.memberships(workspace_id, user_id, role, state)
    values (v_workspace_id, p_actor_id, 'owner', 'active');
  insert into public.mode_entitlements(workspace_id, kind, enabled)
    values (v_workspace_id, 'work', true);
  insert into public.budget_accounts(workspace_id, payer_ref, resource_unit, period_start, period_end, limit_units)
    values (v_workspace_id, v_payer_ref, 'request', pg_catalog.date_trunc('month', pg_catalog.transaction_timestamp()),
      pg_catalog.date_trunc('month', pg_catalog.transaction_timestamp()) + interval '1 month', 25);

  return pg_catalog.jsonb_build_object('schemaVersion', 1, 'workspaceId', v_workspace_id, 'workspaceLabel', v_name);
end
$$;

alter function private.create_first_owner_workspace(uuid, text) owner to noitra_rpc_owner;
grant select, insert on public.workspaces, public.memberships, public.mode_entitlements, public.budget_accounts to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.create_first_owner_workspace(uuid, text) from public, anon, authenticated, noitra_worker;
grant execute on function private.create_first_owner_workspace(uuid, text) to noitra_web;
reset role;

commit;
