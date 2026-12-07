-- Published artifact versions and normalized representations are immutable.
-- Object keys contain only generated UUID components and cannot encode filenames or URLs.

create table private.artifact_versions (
 workspace_id uuid not null,
 attachment_id uuid not null,
 version_id uuid not null default gen_random_uuid(),
 original_attempt_id uuid not null,
 original_ref text not null,
 original_sha256 text not null check(original_sha256 ~ '^[0-9a-f]{64}$'),
 original_bytes bigint not null check(original_bytes between 1 and 8388608),
 detected_media text not null check(detected_media in (
   'text/plain','text/markdown','application/pdf',
   'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
   'image/png','image/jpeg','audio/wav','audio/webm','audio/mp4'
 )),
 scan_receipt_ref uuid not null,
 policy_revision text not null check(length(policy_revision) between 1 and 128),
 published_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,attachment_id,version_id),
 unique(workspace_id,version_id),
 unique(original_ref),
 foreign key(workspace_id,attachment_id) references private.attachments(workspace_id,id) on delete restrict,
 foreign key(workspace_id,attachment_id,original_attempt_id,version_id)
  references private.upload_attempts(workspace_id,attachment_id,id,reserved_version_id) on delete restrict,
 foreign key(workspace_id,attachment_id,original_attempt_id,original_ref,original_sha256,original_bytes)
  references private.upload_attempts(workspace_id,attachment_id,id,object_key,measured_sha256,measured_bytes) on delete restrict,
 check(original_ref=workspace_id::text||'/'||attachment_id::text||'/'||original_attempt_id::text)
);

create table private.representations (
 workspace_id uuid not null,
 attachment_id uuid not null,
 version_id uuid not null,
 representation_id uuid not null default gen_random_uuid(),
 kind text not null check(kind in ('text','raster','transcript')),
 normalizer_revision text not null check(length(normalizer_revision) between 1 and 128),
 sha256 text not null check(sha256 ~ '^[0-9a-f]{64}$'),
 bytes bigint not null check(bytes between 1 and 8388608),
 internal_ref text not null unique,
 provenance jsonb not null check(jsonb_typeof(provenance)='object' and octet_length(convert_to(provenance::text,'UTF8'))<=32768),
 created_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,attachment_id,version_id,representation_id),
 foreign key(workspace_id,attachment_id,version_id)
  references private.artifact_versions(workspace_id,attachment_id,version_id) on delete restrict,
 check((kind='text' and bytes<=262144)
    or (kind='transcript' and bytes<=16384)
    or (kind='raster' and bytes<=8388608)),
 check(internal_ref ~ ('^'||workspace_id::text||'/'||attachment_id::text||'/'||version_id::text||'/'||representation_id::text||'$'))
);

create index artifact_versions_by_attachment
 on private.artifact_versions(workspace_id,attachment_id,published_at desc,version_id desc);
create index representations_by_version
 on private.representations(workspace_id,attachment_id,version_id,kind,representation_id);

alter table private.artifact_versions enable row level security;
alter table private.representations enable row level security;
revoke all on private.artifact_versions,private.representations from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert,delete on private.artifact_versions,private.representations to noitra_rpc_owner;

create function private.guard_published_intake_immutable()
returns trigger language plpgsql security invoker set search_path='' as $$
declare v_workspace uuid; v_attachment uuid;
begin
 if tg_op='UPDATE' then
  raise exception 'PUBLISHED_INTAKE_IMMUTABLE' using errcode='P0001';
 end if;
 v_workspace:=old.workspace_id;
 v_attachment:=old.attachment_id;
 if not exists(
   select 1 from private.attachments a
   where a.workspace_id=v_workspace and a.id=v_attachment and a.state='purged'
  ) then
  raise exception 'INTAKE_PURGE_REQUIRED' using errcode='P0001';
 end if;
 return old;
end $$;

create function private.require_committed_intake_upload()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if not exists(
   select 1 from private.upload_attempts u
   where u.workspace_id=new.workspace_id and u.attachment_id=new.attachment_id
    and u.id=new.original_attempt_id and u.object_key=new.original_ref
    and u.reserved_version_id=new.version_id
    and u.measured_sha256=new.original_sha256 and u.measured_bytes=new.original_bytes
    and u.state='committed'
  ) then
  raise exception 'INTAKE_UPLOAD_NOT_COMMITTED' using errcode='P0001';
 end if;
 return new;
end $$;
create trigger artifact_versions_require_committed_upload before insert on private.artifact_versions
 for each row execute function private.require_committed_intake_upload();

create trigger artifact_versions_immutable before update or delete on private.artifact_versions
 for each row execute function private.guard_published_intake_immutable();
create trigger representations_immutable before update or delete on private.representations
 for each row execute function private.guard_published_intake_immutable();
revoke all on function private.guard_published_intake_immutable() from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.require_committed_intake_upload() from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.guard_published_intake_immutable() owner to noitra_rpc_owner;
alter function private.require_committed_intake_upload() owner to noitra_rpc_owner;
