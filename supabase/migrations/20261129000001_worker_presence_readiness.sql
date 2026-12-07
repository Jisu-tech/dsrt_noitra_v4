-- Publish a minimal worker liveness signal for the public readiness endpoint.
-- The registry contains no job payloads, workspace identifiers, or credentials.
begin;

create table private.worker_presence (
  worker_id uuid primary key,
  first_seen_at timestamptz not null default clock_timestamp(),
  last_heartbeat_at timestamptz not null default clock_timestamp()
);
revoke all on private.worker_presence from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert, update, delete on private.worker_presence to noitra_rpc_owner;

create function private.heartbeat_worker_presence_v1(p_worker_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_seen timestamptz;
begin
  if p_worker_id is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  insert into private.worker_presence(worker_id, first_seen_at, last_heartbeat_at)
  values (p_worker_id, clock_timestamp(), clock_timestamp())
  on conflict (worker_id) do update set last_heartbeat_at = excluded.last_heartbeat_at
  returning last_heartbeat_at into v_seen;
  delete from private.worker_presence where last_heartbeat_at < clock_timestamp() - interval '7 days';
  return jsonb_build_object('schemaVersion', 1, 'workerId', p_worker_id,
    'heartbeatAtUtc', v_seen, 'leaseSeconds', 45);
end
$$;
revoke all on function private.heartbeat_worker_presence_v1(uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.heartbeat_worker_presence_v1(uuid) to noitra_worker;
alter function private.heartbeat_worker_presence_v1(uuid) owner to noitra_rpc_owner;

create function private.release_worker_presence_v1(p_worker_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_deleted integer;
begin
  if p_worker_id is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  delete from private.worker_presence where worker_id = p_worker_id;
  get diagnostics v_deleted = row_count;
  return jsonb_build_object('schemaVersion', 1, 'workerId', p_worker_id,
    'released', v_deleted = 1);
end
$$;
revoke all on function private.release_worker_presence_v1(uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.release_worker_presence_v1(uuid) to noitra_worker;
alter function private.release_worker_presence_v1(uuid) owner to noitra_rpc_owner;

create function private.read_worker_availability_v1()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('schemaVersion', 1,
    'availability', case when exists (
      select 1 from private.worker_presence p
       where p.last_heartbeat_at >= statement_timestamp() - interval '45 seconds'
    ) then 'available' else 'unavailable' end)
$$;
revoke all on function private.read_worker_availability_v1()
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.read_worker_availability_v1() to noitra_web;
alter function private.read_worker_availability_v1() owner to noitra_rpc_owner;

commit;
