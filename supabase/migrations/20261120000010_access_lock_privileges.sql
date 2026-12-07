-- SELECT ... FOR SHARE requires UPDATE privilege on at least one column.
-- Grant only an immutable timestamp column and reject any attempted change.

create function private.guard_access_lock_timestamp()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if new.created_at is distinct from old.created_at then
  raise exception 'ACCESS_RECORD_TIMESTAMP_IMMUTABLE' using errcode='P0001';
 end if;
 return new;
end $$;

create trigger workspaces_created_at_immutable
 before update of created_at on public.workspaces
 for each row execute function private.guard_access_lock_timestamp();
create trigger memberships_created_at_immutable
 before update of created_at on public.memberships
 for each row execute function private.guard_access_lock_timestamp();

revoke all on function private.guard_access_lock_timestamp() from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.guard_access_lock_timestamp() owner to noitra_rpc_owner;

grant update(created_at) on public.workspaces,public.memberships to noitra_rpc_owner;
