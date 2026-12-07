-- N4-11 authenticated, workspace-scoped recent run projection for the simple chat UI.
-- Authored proposal only; do not apply until the ordered chain is PostgreSQL-qualified.

create function private.list_recent_runs(p_actor uuid, p_workspace uuid, p_limit integer default 30)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_runs jsonb;
begin
  if p_actor is null or p_workspace is null or p_limit is null or p_limit not between 1 and 100 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
    where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active'
  ) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'runId', r.id,
      'title', left(regexp_replace(coalesce(i.payload->>'text', ''), '[[:space:]]+', ' ', 'g'), 128),
      'mode', r.kind,
      'status', r.status,
      'statusVersion', r.status_version::text,
      'createdAt', r.created_at,
      'lanes', coalesce((
        select jsonb_agg(jsonb_build_object('kind', l.kind, 'status', l.status) order by l.kind)
        from public.run_lanes l where l.workspace_id = r.workspace_id and l.run_id = r.id
      ), '[]'::jsonb)
    ) order by r.created_at desc, r.id desc
  ), '[]'::jsonb) into v_runs
  from (
    select r.workspace_id, r.id, r.kind, r.status, r.status_version, r.created_at, r.input_id
    from public.runs r
    where r.workspace_id = p_workspace
    order by r.created_at desc, r.id desc
    limit p_limit
  ) r
  join public.input_snapshots i on i.workspace_id = r.workspace_id and i.id = r.input_id;

  return jsonb_build_object('schemaVersion', 1, 'runs', v_runs);
end
$$;

revoke all on function private.list_recent_runs(uuid, uuid, integer)
  from public, anon, authenticated, noitra_worker;
grant execute on function private.list_recent_runs(uuid, uuid, integer) to noitra_web;
alter function private.list_recent_runs(uuid, uuid, integer) owner to noitra_rpc_owner;
grant select on public.workspaces, public.memberships, public.runs, public.run_lanes,
  public.input_snapshots to noitra_rpc_owner;
