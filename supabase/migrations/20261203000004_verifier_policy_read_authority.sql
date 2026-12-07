-- The dedicated verifier may read immutable gate declarations and predicate
-- configs through narrow security-definer RPCs. It receives no table access.
begin;

set local role noitra_rpc_owner;

revoke all on function private.read_evaluation_gate_policy(text,text)
  from public, anon, authenticated, noitra_web, noitra_verifier;
revoke all on function private.read_evaluation_predicate_configs_v1(text[])
  from public, anon, authenticated, noitra_web, noitra_verifier;

grant execute on function private.read_evaluation_gate_policy(text,text)
  to noitra_worker, noitra_verifier;
grant execute on function private.read_evaluation_predicate_configs_v1(text[])
  to noitra_worker, noitra_verifier;

commit;
