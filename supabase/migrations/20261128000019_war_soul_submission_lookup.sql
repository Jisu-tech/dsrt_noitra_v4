begin;
set local role noitra_rpc_owner;

create function private.find_war_soul_submission(p_actor uuid,p_workspace uuid,p_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_receipt jsonb;
begin
  if not exists (
    select 1 from public.memberships m
    join public.workspaces w on w.id=m.workspace_id and w.state='active'
    where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active'
  ) then raise exception 'NOT_FOUND' using errcode='P0001'; end if;

  select s.receipt into v_receipt
  from public.submission_keys s
  where s.workspace_id=p_workspace and s.user_id=p_actor
    and s.operation='war_soul' and s.key=p_key;
  return v_receipt;
end $$;

revoke all on function private.find_war_soul_submission(uuid,uuid,text) from public,anon,authenticated,noitra_worker;
grant execute on function private.find_war_soul_submission(uuid,uuid,text) to noitra_web;

reset role;
commit;
