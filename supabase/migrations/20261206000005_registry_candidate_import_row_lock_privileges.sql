begin;

set local role postgres;

-- SELECT ... FOR SHARE needs UPDATE on a selected column. These narrow grants
-- support locking immutable source rows; append-only triggers still reject writes.
grant update (scan_fence) on public.registry_scan_completions to noitra_rpc_owner;
grant update (source_scope_digest) on public.registry_model_identity_reviews to noitra_rpc_owner;
grant update (bundle_digest) on private.registry_provider_partition_candidate_imports to noitra_rpc_owner;

commit;
