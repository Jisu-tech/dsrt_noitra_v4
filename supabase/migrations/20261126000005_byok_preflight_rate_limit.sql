begin;

create table private.byok_provider_preflight_buckets (
  workspace_id uuid not null,
  actor_id uuid not null,
  window_start timestamptz not null,
  request_count integer not null check (request_count between 1 and 5),
  primary key (workspace_id, actor_id)
);
alter table private.byok_provider_preflight_buckets enable row level security;
revoke all on private.byok_provider_preflight_buckets from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert, update on private.byok_provider_preflight_buckets to noitra_rpc_owner;

set local role noitra_rpc_owner;

create function private.assert_byok_provider_preflight_rate_limit(p_actor_id uuid, p_workspace_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_window timestamptz := date_trunc('minute', clock_timestamp());
  v_request_count integer;
begin
  if p_actor_id is null or p_workspace_id is null
     or not exists (
       select 1 from public.memberships m
       join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
       where m.workspace_id = p_workspace_id and m.user_id = p_actor_id
         and m.state = 'active' and m.role <> 'viewer'
     ) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  insert into private.byok_provider_preflight_buckets(workspace_id, actor_id, window_start, request_count)
  values (p_workspace_id, p_actor_id, v_window, 1)
  on conflict (workspace_id, actor_id) do update
     set window_start = excluded.window_start,
         request_count = case
           when private.byok_provider_preflight_buckets.window_start = excluded.window_start
             then private.byok_provider_preflight_buckets.request_count + 1
           else 1
         end
   where private.byok_provider_preflight_buckets.window_start <> excluded.window_start
      or private.byok_provider_preflight_buckets.request_count < 5
  returning request_count into v_request_count;

  if v_request_count is null then
    raise exception 'RATE_LIMITED' using errcode = 'P0001';
  end if;
  return true;
end
$$;

alter function private.assert_byok_provider_preflight_rate_limit(uuid, uuid) owner to noitra_rpc_owner;
revoke all on function private.assert_byok_provider_preflight_rate_limit(uuid, uuid)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.assert_byok_provider_preflight_rate_limit(uuid, uuid) to noitra_web;

reset role;
commit;
