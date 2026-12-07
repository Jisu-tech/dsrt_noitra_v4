begin;

-- Publication now requires a reviewed immutable decision and a fenced worker
-- lease. Retire the legacy publisher RPC so callers cannot enter the old path.
set local role noitra_rpc_owner;
revoke all on function private.publish_registry_catalog(
 text,bigint,text,text,timestamptz,uuid,uuid,uuid,bigint,uuid,uuid[]
) from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_scanner,
 noitra_registry_publisher,noitra_registry_operator;
reset role;

commit;
