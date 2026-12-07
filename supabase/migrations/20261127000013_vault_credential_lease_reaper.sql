begin;

-- Expired credential lease rows are secret-free, but must be closed so a crash
-- cannot leave stale lease state indefinitely or block later resolution checks.
create function private.expire_execution_vault_credential_leases_v1(p_batch_size integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_expired integer;
begin
  if p_batch_size is null or p_batch_size not between 1 and 100 then
    raise exception 'EXECUTION_CREDENTIAL_REAPER_REQUEST_INVALID' using errcode = 'P0001';
  end if;

  with candidates as materialized (
    select l.workspace_id, l.lease_id
    from private.execution_credential_leases l
    where l.state = 'leased' and l.expires_at <= clock_timestamp()
    order by l.expires_at, l.workspace_id, l.lease_id
    for update skip locked
    limit p_batch_size
  ), expired as (
    update private.execution_credential_leases l
    set state = 'expired'
    from candidates c
    where l.workspace_id = c.workspace_id and l.lease_id = c.lease_id
      and l.state = 'leased' and l.expires_at <= clock_timestamp()
    returning 1
  )
  select count(*)::integer into v_expired from expired;

  return v_expired;
end;
$$;

alter function private.expire_execution_vault_credential_leases_v1(integer) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.expire_execution_vault_credential_leases_v1(integer)
  from public, anon, authenticated, noitra_web, noitra_registry_operator,
       noitra_registry_scanner, noitra_registry_publisher;
grant execute on function private.expire_execution_vault_credential_leases_v1(integer) to noitra_worker;
reset role;

commit;
