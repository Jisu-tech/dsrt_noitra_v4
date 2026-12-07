-- PostgreSQL requires UPDATE permission on at least one column for SELECT FOR
-- SHARE. Grant it only on the immutable revision key; the append-only trigger
-- continues to reject every UPDATE and DELETE.
begin;

grant update (catalog_revision)
  on table private.planning_catalog_import_reviews
  to noitra_rpc_owner;

commit;
