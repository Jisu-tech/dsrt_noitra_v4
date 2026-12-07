begin;

-- SELECT ... FOR SHARE requires UPDATE on at least one selected column in
-- PostgreSQL. These keys are immutable and append-only triggers reject all
-- updates, so grant only the minimal lock privilege needed by the RPC owner.
grant update (catalog_revision_id) on private.planning_catalog_revisions to noitra_rpc_owner;
grant update (request_id) on private.planning_catalog_transition_requests to noitra_rpc_owner;

commit;
