-- Let the separately authenticated verifier load only the exact settled
-- evaluation source projection used by the serving publisher.
begin;

set local role noitra_rpc_owner;

revoke all on function private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)
  to noitra_worker, noitra_verifier;

commit;
