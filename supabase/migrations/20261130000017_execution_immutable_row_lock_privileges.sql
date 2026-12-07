-- PostgreSQL requires UPDATE privilege on at least one column for SELECT FOR
-- SHARE/UPDATE. These immutable records are locked to serialize readers with
-- their parent ledger operations. Grant only a single immutable key column;
-- append-only triggers reject updates and ordinary callers remain revoked.
begin;
grant update (allocation_id) on public.route_hold_allocations to noitra_rpc_owner;
grant update (node_id) on public.route_bound_nodes to noitra_rpc_owner;
commit;
