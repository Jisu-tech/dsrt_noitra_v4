-- Revoke attachment-derived context grants whenever source access changes.
begin;
set local role noitra_rpc_owner;

create function private.revoke_attachment_context_grants()
returns trigger language plpgsql security definer set search_path='' as $$
begin
 if exists (
  select 1 from private.context_attachment_source_refs ar
   join private.context_source_grants g on g.workspace_id=ar.workspace_id
    and g.source_version_id=ar.source_version_id and g.principal_id=new.owner_id
   where ar.workspace_id=new.workspace_id and ar.attachment_id=new.id
    and g.active and g.grant_epoch=9223372036854775807
 ) then
  raise exception 'CONTEXT_GRANT_EPOCH_EXHAUSTED' using errcode='P0001';
 end if;
 update private.context_source_grants g set active=false,grant_epoch=g.grant_epoch+1,updated_by=new.owner_id
  where g.workspace_id=new.workspace_id and g.principal_id=new.owner_id and g.active
   and g.source_version_id in (
    select ar.source_version_id from private.context_attachment_source_refs ar
     where ar.workspace_id=new.workspace_id and ar.attachment_id=new.id
   );
 return new;
end $$;

alter function private.revoke_attachment_context_grants() owner to noitra_rpc_owner;
revoke all on function private.revoke_attachment_context_grants() from public,anon,authenticated,noitra_web,noitra_worker;
grant execute on function private.revoke_attachment_context_grants() to postgres;
reset role;
create trigger attachments_revoke_context_grants
 after update of state,access_epoch on private.attachments
 for each row when (
  old.access_epoch is distinct from new.access_epoch
  or (old.state is distinct from new.state and new.state in ('revoked','purged','expired','rejected'))
 ) execute function private.revoke_attachment_context_grants();

reset role;
commit;
