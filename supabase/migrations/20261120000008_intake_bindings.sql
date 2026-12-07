-- Quote and run references freeze exact attachment versions and preserve order.
-- Admission can copy only the quoted pins; live authorization is still rechecked by its command.

alter table public.quotes
 add constraint quotes_workspace_identity unique(workspace_id,id,user_id);
alter table public.runs
 add constraint runs_workspace_identity unique(workspace_id,id,user_id),
 add constraint runs_workspace_quote_identity unique(workspace_id,id,quote_id,user_id);

create table private.quote_input_refs (
 workspace_id uuid not null,
 quote_id uuid not null,
 user_id uuid not null,
 position smallint not null check(position between 0 and 3),
 attachment_id uuid not null,
 version_id uuid not null,
 access_epoch bigint not null check(access_epoch > 0),
 pinned_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,quote_id,position),
 unique(workspace_id,quote_id,attachment_id),
 unique(workspace_id,quote_id,position,attachment_id,version_id,user_id,access_epoch),
 foreign key(workspace_id,quote_id,user_id)
  references public.quotes(workspace_id,id,user_id) on delete restrict,
 foreign key(workspace_id,attachment_id,user_id)
  references private.attachments(workspace_id,id,owner_id) on delete restrict,
 foreign key(workspace_id,attachment_id,version_id)
  references private.artifact_versions(workspace_id,attachment_id,version_id) on delete restrict
);

create table private.run_input_refs (
 workspace_id uuid not null,
 run_id uuid not null,
 quote_id uuid not null,
 user_id uuid not null,
 position smallint not null check(position between 0 and 3),
 attachment_id uuid not null,
 version_id uuid not null,
 access_epoch bigint not null check(access_epoch > 0),
 pinned_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,run_id,position),
 unique(workspace_id,run_id,attachment_id),
 foreign key(workspace_id,run_id,quote_id,user_id)
  references public.runs(workspace_id,id,quote_id,user_id) on delete restrict,
 foreign key(workspace_id,quote_id,position,attachment_id,version_id,user_id,access_epoch)
  references private.quote_input_refs(workspace_id,quote_id,position,attachment_id,version_id,user_id,access_epoch) on delete restrict,
 foreign key(workspace_id,attachment_id,version_id)
  references private.artifact_versions(workspace_id,attachment_id,version_id) on delete restrict
);

create index quote_input_refs_by_attachment
 on private.quote_input_refs(workspace_id,attachment_id,quote_id);
create index run_input_refs_by_attachment
 on private.run_input_refs(workspace_id,attachment_id,run_id);

alter table private.quote_input_refs enable row level security;
alter table private.run_input_refs enable row level security;
revoke all on private.quote_input_refs,private.run_input_refs from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert,delete on private.quote_input_refs,private.run_input_refs to noitra_rpc_owner;

create function private.guard_input_binding_lifecycle()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if tg_op='UPDATE' then
  raise exception 'INPUT_BINDING_IMMUTABLE' using errcode='P0001';
 end if;
 if not exists(
   select 1 from private.attachments a
   where a.workspace_id=old.workspace_id and a.id=old.attachment_id and a.state='purged'
  ) then
  raise exception 'INTAKE_PURGE_REQUIRED' using errcode='P0001';
 end if;
 return old;
end $$;
create trigger quote_input_refs_immutable before update or delete on private.quote_input_refs
 for each row execute function private.guard_input_binding_lifecycle();
create trigger run_input_refs_immutable before update or delete on private.run_input_refs
 for each row execute function private.guard_input_binding_lifecycle();
revoke all on function private.guard_input_binding_lifecycle() from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.guard_input_binding_lifecycle() owner to noitra_rpc_owner;
