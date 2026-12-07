-- N4-04 source identity, current grants, pinned index revisions, and chunks.

create function private.text_array_has_unique_values(p_values text[])
returns boolean language sql immutable strict set search_path = '' as $$
  select cardinality(p_values) = count(distinct value)::integer
  from unnest(p_values) as valueset(value)
$$;

alter table private.representations
  add constraint representations_content_pin_unique
  unique (workspace_id, attachment_id, version_id, representation_id, sha256);

create table private.context_sources (
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  source_id uuid not null default gen_random_uuid(),
  source_kind text not null check (source_kind in ('task', 'attachment', 'turn', 'memory', 'external')),
  owner_id uuid references auth.users(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, source_id),
  unique (workspace_id, source_id, source_kind)
);

create table private.context_source_versions (
  workspace_id uuid not null,
  source_id uuid not null,
  source_version_id uuid not null default gen_random_uuid(),
  source_kind text not null check (source_kind in ('task', 'attachment', 'turn', 'memory', 'external')),
  representation_id uuid not null,
  representation_digest text not null check (representation_digest ~ '^[0-9a-f]{64}$'),
  source_access_epoch bigint not null check (source_access_epoch >= 0),
  authority text not null check (authority in ('user_supplied', 'historical', 'official', 'secondary', 'unknown')),
  effective_at timestamptz,
  captured_at timestamptz,
  metadata jsonb not null default '{}'::jsonb
    check (jsonb_typeof(metadata) = 'object' and octet_length(convert_to(metadata::text, 'UTF8')) <= 8192),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, source_version_id),
  unique (workspace_id, source_id, source_version_id),
  unique (workspace_id, source_version_id, source_kind),
  unique (workspace_id, source_version_id, representation_id, representation_digest),
  unique (workspace_id, source_version_id, representation_id, representation_digest, source_access_epoch),
  foreign key (workspace_id, source_id, source_kind)
    references private.context_sources(workspace_id, source_id, source_kind) on delete restrict
);

create table private.context_task_source_refs (
  workspace_id uuid not null,
  source_version_id uuid not null,
  source_kind text not null default 'task' check (source_kind = 'task'),
  input_id uuid not null,
  primary key (workspace_id, source_version_id),
  foreign key (workspace_id, source_version_id)
    references private.context_source_versions(workspace_id, source_version_id) on delete restrict,
  foreign key (workspace_id, source_version_id, source_kind)
    references private.context_source_versions(workspace_id, source_version_id, source_kind) on delete restrict,
  foreign key (workspace_id, input_id)
    references public.input_snapshots(workspace_id, id) on delete restrict
);

create table private.context_attachment_source_refs (
  workspace_id uuid not null,
  source_version_id uuid not null,
  source_kind text not null default 'attachment' check (source_kind = 'attachment'),
  attachment_id uuid not null,
  artifact_version_id uuid not null,
  representation_id uuid not null,
  representation_digest text not null check (representation_digest ~ '^[0-9a-f]{64}$'),
  primary key (workspace_id, source_version_id),
  unique (workspace_id, attachment_id, artifact_version_id, representation_id),
  foreign key (workspace_id, source_version_id, source_kind)
    references private.context_source_versions(workspace_id, source_version_id, source_kind) on delete restrict,
  foreign key (workspace_id, source_version_id, representation_id, representation_digest)
    references private.context_source_versions(workspace_id, source_version_id, representation_id, representation_digest) on delete restrict,
  foreign key (workspace_id, attachment_id, artifact_version_id, representation_id)
    references private.representations(workspace_id, attachment_id, version_id, representation_id) on delete restrict,
  foreign key (workspace_id, attachment_id, artifact_version_id, representation_id, representation_digest)
    references private.representations(workspace_id, attachment_id, version_id, representation_id, sha256) on delete restrict
);

create table private.context_source_grants (
  workspace_id uuid not null,
  source_version_id uuid not null,
  grant_id uuid not null default gen_random_uuid(),
  principal_id uuid not null references auth.users(id) on delete restrict,
  allowed_purposes text[] not null check (cardinality(allowed_purposes) between 1 and 5
    and array_position(allowed_purposes, null) is null
    and private.text_array_has_unique_values(allowed_purposes)),
  grant_epoch bigint not null default 1 check (grant_epoch > 0),
  active boolean not null default true,
  expires_at timestamptz,
  created_by uuid not null references auth.users(id) on delete restrict,
  updated_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, source_version_id, principal_id),
  unique (workspace_id, grant_id),
  unique (workspace_id, grant_id, grant_epoch),
  unique (workspace_id, source_version_id, principal_id, grant_epoch),
  foreign key (workspace_id, source_version_id)
    references private.context_source_versions(workspace_id, source_version_id) on delete restrict
);

create table private.context_source_grant_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  grant_id uuid not null,
  source_version_id uuid not null,
  principal_id uuid not null references auth.users(id) on delete restrict,
  allowed_purposes text[] not null check (cardinality(allowed_purposes) between 1 and 5
    and array_position(allowed_purposes, null) is null
    and private.text_array_has_unique_values(allowed_purposes)),
  grant_epoch bigint not null check (grant_epoch > 0),
  active boolean not null,
  expires_at timestamptz,
  actor_id uuid not null references auth.users(id) on delete restrict,
  changed_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  unique (workspace_id, source_version_id, principal_id, grant_epoch),
  unique (workspace_id, grant_id, grant_epoch),
  unique (workspace_id, grant_id, grant_epoch, principal_id),
  unique (workspace_id, source_version_id, grant_id, grant_epoch, principal_id),
  foreign key (workspace_id, grant_id) references private.context_source_grants(workspace_id, grant_id) on delete restrict,
  foreign key (workspace_id, source_version_id)
    references private.context_source_versions(workspace_id, source_version_id) on delete restrict
);

create table private.context_index_revisions (
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  index_revision_id uuid not null default gen_random_uuid(),
  revision text not null check (length(revision) between 1 and 128),
  tokenizer_revision text not null check (length(tokenizer_revision) between 1 and 128),
  normalizer_revision text not null check (length(normalizer_revision) between 1 and 128),
  engine_profile text not null check (length(engine_profile) between 1 and 128),
  state text not null default 'building' check (state in ('building', 'complete', 'failed', 'revoked')),
  expected_chunk_count integer not null check (expected_chunk_count between 0 and 1000000),
  actual_chunk_count integer not null default 0 check (actual_chunk_count between 0 and 1000000),
  build_digest text check (build_digest is null or build_digest ~ '^[0-9a-f]{64}$'),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  primary key (workspace_id, index_revision_id),
  unique (workspace_id, revision),
  check ((state = 'complete' and completed_at is not null
      and actual_chunk_count = expected_chunk_count and build_digest is not null)
    or (state <> 'complete' and completed_at is null))
);

create table private.context_chunks (
  workspace_id uuid not null,
  chunk_id uuid not null default gen_random_uuid(),
  source_version_id uuid not null,
  representation_id uuid not null,
  representation_digest text not null check (representation_digest ~ '^[0-9a-f]{64}$'),
  index_revision_id uuid not null,
  start_byte bigint not null check (start_byte >= 0),
  end_byte bigint not null check (end_byte > start_byte),
  excerpt text not null check (octet_length(convert_to(excerpt, 'UTF8')) between 1 and 524288),
  excerpt_digest text not null check (excerpt_digest ~ '^[0-9a-f]{64}$'),
  search_projection text not null check (octet_length(convert_to(search_projection, 'UTF8')) <= 262144),
  search_vector tsvector generated always as (to_tsvector('simple'::regconfig, search_projection)) stored,
  locator jsonb not null default '{}'::jsonb
    check (jsonb_typeof(locator) = 'object' and octet_length(convert_to(locator::text, 'UTF8')) <= 4096),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, chunk_id),
  unique (workspace_id, source_version_id, index_revision_id, start_byte, end_byte),
  foreign key (workspace_id, source_version_id, representation_id, representation_digest)
    references private.context_source_versions(workspace_id, source_version_id, representation_id, representation_digest) on delete restrict,
  foreign key (workspace_id, index_revision_id)
    references private.context_index_revisions(workspace_id, index_revision_id) on delete restrict,
  check (end_byte - start_byte = octet_length(convert_to(excerpt, 'UTF8'))),
  check (encode(extensions.digest(convert_to(excerpt, 'UTF8'), 'sha256'), 'hex') = excerpt_digest)
);

create table private.context_media_descriptors (
  workspace_id uuid not null,
  media_id uuid not null default gen_random_uuid(),
  source_version_id uuid not null,
  representation_id uuid not null,
  representation_digest text not null check (representation_digest ~ '^[0-9a-f]{64}$'),
  width_px integer not null check (width_px between 1 and 20000),
  height_px integer not null check (height_px between 1 and 20000),
  media_bytes bigint not null check (media_bytes between 1 and 8388608),
  broker_ref uuid not null,
  metadata jsonb not null default '{}'::jsonb
    check (jsonb_typeof(metadata) = 'object' and octet_length(convert_to(metadata::text, 'UTF8')) <= 4096),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, media_id),
  unique (workspace_id, source_version_id, representation_id),
  foreign key (workspace_id, source_version_id, representation_id, representation_digest)
    references private.context_source_versions(workspace_id, source_version_id, representation_id, representation_digest) on delete restrict
);

create index context_source_versions_by_source
  on private.context_source_versions(workspace_id, source_id, source_version_id);
create index context_grants_active
  on private.context_source_grants(workspace_id, principal_id, source_version_id)
  where active;
create index context_chunks_lookup
  on private.context_chunks(workspace_id, source_version_id, index_revision_id, start_byte, chunk_id);
create index context_chunks_search on private.context_chunks using gin(search_vector);

create function private.guard_context_source_grant_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.workspace_id is distinct from old.workspace_id
     or new.source_version_id is distinct from old.source_version_id
     or new.principal_id is distinct from old.principal_id
     or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at then
    raise exception 'CONTEXT_GRANT_IDENTITY_IMMUTABLE' using errcode = 'P0001';
  end if;
  if new.grant_epoch <> old.grant_epoch + 1
     or new.updated_by is null
     or (new.active is not distinct from old.active and new.expires_at is not distinct from old.expires_at
       and new.allowed_purposes is not distinct from old.allowed_purposes) then
    raise exception 'CONTEXT_GRANT_EPOCH_MISMATCH' using errcode = 'P0001';
  end if;
  new.updated_at := clock_timestamp();
  return new;
end
$$;

create function private.record_context_source_grant_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.context_source_grant_events(workspace_id, grant_id, source_version_id, principal_id,
    allowed_purposes, grant_epoch, active, expires_at, actor_id)
  values (new.workspace_id, new.grant_id, new.source_version_id, new.principal_id, new.allowed_purposes,
    new.grant_epoch, new.active, new.expires_at, new.updated_by);
  return new;
end
$$;

create function private.reject_context_source_grant_event_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;

create trigger context_source_versions_append_only
  before update or delete on private.context_source_versions
  for each row execute function private.reject_append_only_change();
create trigger context_sources_append_only
  before update or delete on private.context_sources
  for each row execute function private.reject_append_only_change();
create trigger context_task_source_refs_append_only
  before update or delete on private.context_task_source_refs
  for each row execute function private.reject_append_only_change();
create trigger context_attachment_source_refs_append_only
  before update or delete on private.context_attachment_source_refs
  for each row execute function private.reject_append_only_change();
create trigger context_grant_identity_guard
  before update on private.context_source_grants
  for each row execute function private.guard_context_source_grant_update();
create trigger context_grant_audit_insert
  after insert or update on private.context_source_grants
  for each row execute function private.record_context_source_grant_change();
create trigger context_grant_events_append_only
  before update or delete on private.context_source_grant_events
  for each row execute function private.reject_context_source_grant_event_change();
create trigger context_chunks_append_only
  before update or delete on private.context_chunks
  for each row execute function private.reject_append_only_change();
create trigger context_media_descriptors_append_only
  before update or delete on private.context_media_descriptors
  for each row execute function private.reject_append_only_change();

alter table private.context_sources enable row level security;
alter table private.context_source_versions enable row level security;
alter table private.context_task_source_refs enable row level security;
alter table private.context_attachment_source_refs enable row level security;
alter table private.context_source_grants enable row level security;
alter table private.context_source_grant_events enable row level security;
alter table private.context_index_revisions enable row level security;
alter table private.context_chunks enable row level security;
alter table private.context_media_descriptors enable row level security;
revoke all on private.context_sources, private.context_source_versions, private.context_task_source_refs,
  private.context_attachment_source_refs, private.context_source_grants, private.context_source_grant_events,
  private.context_index_revisions, private.context_chunks, private.context_media_descriptors
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.guard_context_source_grant_update() from public, anon, authenticated;
revoke all on function private.record_context_source_grant_change() from public, anon, authenticated;
revoke all on function private.reject_context_source_grant_event_change() from public, anon, authenticated;
grant execute on function private.text_array_has_unique_values(text[]) to noitra_rpc_owner;

grant select, insert on private.context_sources to noitra_rpc_owner;
grant select, insert, update on private.context_source_grants,
  private.context_index_revisions to noitra_rpc_owner;
grant select, insert on private.context_source_versions, private.context_task_source_refs,
  private.context_attachment_source_refs, private.context_source_grant_events,
  private.context_chunks, private.context_media_descriptors to noitra_rpc_owner;
grant select on private.attachments, private.artifact_versions, private.representations,
  public.input_snapshots to noitra_rpc_owner;
