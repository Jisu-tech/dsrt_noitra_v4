-- N4-02 intake artifact metadata. Content bytes remain in private Storage and are
-- reachable only through a server-side broker; browser roles have no object policy.

-- These fixed buckets are provisioned through the Supabase Storage API/Dashboard.
-- Supabase owns the storage schema; do not mutate storage.buckets or storage.objects
-- here. Private buckets with no permissive browser policy deny browser access.
-- Check every external precondition before creating any application objects.
do $storage_access_guard$
declare v_rls_enabled boolean;
begin
 select c.relrowsecurity into v_rls_enabled
 from pg_catalog.pg_class c
 where c.oid=to_regclass('storage.objects');
 if coalesce(v_rls_enabled,false) is not true then
  raise exception 'STORAGE_OBJECT_RLS_NOT_ENABLED' using errcode='55000';
 end if;
 if exists(
  select 1 from pg_catalog.pg_policies p
  where p.schemaname='storage' and p.tablename='objects'
    and p.permissive='PERMISSIVE'
    and p.roles && array['public','anon','authenticated']::name[]
 ) then
  raise exception 'STORAGE_BROWSER_POLICY_REVIEW_REQUIRED' using errcode='55000';
 end if;
end
$storage_access_guard$;

do $storage_bucket_guard$
begin
 if exists(
  select 1 from (values ('noitra-input-originals'),('noitra-input-derived')) as expected(bucket_id)
  where not exists(
   select 1 from storage.buckets b
   where b.id=expected.bucket_id and b.name=expected.bucket_id and b.public is false
     and b.file_size_limit=8388608
  )
 ) then
  raise exception 'INTAKE_STORAGE_BUCKETS_NOT_READY' using errcode='55000';
 end if;
end
$storage_bucket_guard$;

create table private.attachments (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 id uuid not null default gen_random_uuid(),
 owner_id uuid not null,
 declared_format text not null check(length(declared_format) between 1 and 128),
 display_name text not null check(octet_length(display_name) between 1 and 180),
 declared_bytes bigint not null check(declared_bytes between 1 and 8388608),
 state text not null default 'created' check(state in (
   'created','receiving','stored','scanning','normalizing','needs_confirmation',
   'ready','expired','rejected','revoked','purged'
 )),
 access_epoch bigint not null default 1 check(access_epoch > 0),
 intake_policy_revision text not null references public.policy_revisions(revision) on delete restrict,
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 primary key(workspace_id,id),
 unique(workspace_id,id,owner_id),
 foreign key(workspace_id,owner_id) references public.memberships(workspace_id,user_id) on delete restrict,
 check(expires_at > created_at)
);

create table private.upload_attempts (
 workspace_id uuid not null,
 attachment_id uuid not null,
 id uuid not null default gen_random_uuid(),
 reserved_version_id uuid not null default gen_random_uuid(),
 attachment_access_epoch bigint not null check(attachment_access_epoch > 0),
 idempotency_digest text not null check(idempotency_digest ~ '^[0-9a-f]{64}$'),
 object_key text not null check(length(object_key) between 1 and 512),
 expected_bytes bigint not null check(expected_bytes between 1 and 8388608),
 measured_bytes bigint check(measured_bytes between 1 and 8388608),
 measured_sha256 text check(measured_sha256 ~ '^[0-9a-f]{64}$'),
 state text not null check(state in ('receiving','prepared','stored','committed','delete_pending','deleted','failed')),
 lease_owner uuid,
 committed_by uuid,
 lease_fence bigint not null check(lease_fence > 0),
 lease_until timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 completed_at timestamptz,
 primary key(workspace_id,attachment_id,id),
 unique(workspace_id,attachment_id,idempotency_digest),
 unique(workspace_id,attachment_id,id,reserved_version_id),
 unique(workspace_id,attachment_id,id,object_key,measured_sha256,measured_bytes),
 unique(object_key),
 foreign key(workspace_id,attachment_id) references private.attachments(workspace_id,id) on delete restrict,
 check((measured_bytes is null) = (measured_sha256 is null)),
 check((state in ('receiving','prepared') and lease_owner is not null and lease_until is not null)
    or (state not in ('receiving','prepared') and lease_owner is null and lease_until is null)),
 check((state in ('receiving','failed') and measured_bytes is null)
    or (state not in ('receiving','failed') and measured_bytes is not null)),
 check(object_key=workspace_id::text||'/'||attachment_id::text||'/'||id::text),
 check((state='committed' and completed_at is not null and committed_by is not null)
    or (state<>'committed' and committed_by is null))
);

create index attachments_owner_state_expiry
 on private.attachments(workspace_id,owner_id,state,expires_at,id);
create index attachments_expiry_reaper
 on private.attachments(expires_at,workspace_id,id)
 where state in ('created','receiving','stored','scanning','normalizing','needs_confirmation','ready');
create index upload_attempts_recovery
 on private.upload_attempts(lease_until,workspace_id,attachment_id,id)
 where state in ('receiving','prepared');
create index upload_attempts_cleanup
 on private.upload_attempts(created_at,workspace_id,attachment_id,id)
 where state in ('delete_pending','failed');

alter table private.attachments enable row level security;
alter table private.upload_attempts enable row level security;
revoke all on private.attachments,private.upload_attempts from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert,update on private.attachments,private.upload_attempts to noitra_rpc_owner;

-- Preserve artifact identity while allowing authorized routines to move workflow state.
create function private.guard_attachment_identity()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if new.workspace_id is distinct from old.workspace_id
  or new.id is distinct from old.id
  or new.owner_id is distinct from old.owner_id
  or new.declared_format is distinct from old.declared_format
  or new.display_name is distinct from old.display_name
  or new.declared_bytes is distinct from old.declared_bytes
  or new.created_at is distinct from old.created_at then
  raise exception 'ATTACHMENT_IDENTITY_IMMUTABLE' using errcode='P0001';
 end if;
 if new.access_epoch < old.access_epoch then
  raise exception 'ATTACHMENT_ACCESS_EPOCH_CANNOT_DECREASE' using errcode='P0001';
 end if;
 return new;
end $$;
create trigger attachments_identity_guard before update on private.attachments
 for each row execute function private.guard_attachment_identity();
revoke all on function private.guard_attachment_identity() from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.guard_attachment_identity() owner to noitra_rpc_owner;

