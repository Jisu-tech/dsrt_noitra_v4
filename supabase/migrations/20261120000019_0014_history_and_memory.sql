-- N4-04 committed conversation history and explicit, opt-in user memory.

alter table private.context_source_versions
  add constraint context_source_versions_identity_kind_unique
  unique (workspace_id, source_version_id, source_id, source_kind);

create table private.context_conversations (
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  conversation_id uuid not null default gen_random_uuid(),
  principal_id uuid not null references auth.users(id) on delete restrict,
  access_epoch bigint not null default 1 check (access_epoch > 0),
  state text not null default 'active' check (state in ('active', 'revoked', 'purged')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, conversation_id),
  unique (workspace_id, conversation_id, principal_id),
  foreign key (workspace_id, principal_id) references public.memberships(workspace_id, user_id) on delete restrict
);

create table private.context_turn_versions (
  workspace_id uuid not null,
  conversation_id uuid not null,
  turn_id uuid not null default gen_random_uuid(),
  turn_version_id uuid not null default gen_random_uuid(),
  principal_id uuid not null,
  sequence_no bigint not null check (sequence_no > 0),
  role text not null check (role in ('user', 'assistant')),
  content_digest text not null check (content_digest ~ '^[0-9a-f]{64}$'),
  content_ref uuid not null,
  content_bytes integer not null check (content_bytes between 1 and 262144),
  committed_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, turn_version_id),
  unique (workspace_id, conversation_id, sequence_no),
  unique (workspace_id, turn_id, turn_version_id),
  foreign key (workspace_id, conversation_id, principal_id)
    references private.context_conversations(workspace_id, conversation_id, principal_id) on delete restrict
);

create table private.context_turn_source_refs (
  workspace_id uuid not null,
  source_version_id uuid not null,
  source_id uuid not null,
  source_kind text not null default 'turn' check (source_kind = 'turn'),
  turn_id uuid not null,
  turn_version_id uuid not null,
  primary key (workspace_id, source_version_id),
  unique (workspace_id, turn_version_id),
  foreign key (workspace_id, source_version_id, source_id, source_kind)
    references private.context_source_versions(workspace_id, source_version_id, source_id, source_kind) on delete restrict,
  foreign key (workspace_id, turn_id, turn_version_id)
    references private.context_turn_versions(workspace_id, turn_id, turn_version_id) on delete restrict
);

create table private.memory_consent (
  workspace_id uuid not null,
  principal_id uuid not null,
  enabled boolean not null default false,
  consent_epoch bigint not null default 1 check (consent_epoch > 0),
  changed_by uuid not null references auth.users(id) on delete restrict,
  changed_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, principal_id),
  foreign key (workspace_id, principal_id) references public.memberships(workspace_id, user_id) on delete restrict
);

create table private.memory_consent_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  principal_id uuid not null,
  consent_epoch bigint not null check (consent_epoch > 0),
  enabled boolean not null,
  actor_id uuid not null references auth.users(id) on delete restrict,
  changed_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  unique (workspace_id, principal_id, consent_epoch),
  foreign key (workspace_id, principal_id) references public.memberships(workspace_id, user_id) on delete restrict
);

create table private.memory_entries (
  workspace_id uuid not null,
  entry_id uuid not null default gen_random_uuid(),
  principal_id uuid not null,
  namespace text not null default 'preferences' check (namespace = 'preferences'),
  memory_key text not null check (memory_key in ('preferred_output_language', 'preferred_units', 'preferred_style')),
  active_version_id uuid,
  revision bigint not null default 0 check (revision >= 0),
  access_epoch bigint not null default 1 check (access_epoch > 0),
  state text not null default 'active' check (state in ('active', 'revoked', 'purged')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, entry_id),
  unique (workspace_id, entry_id, principal_id),
  foreign key (workspace_id, principal_id) references public.memberships(workspace_id, user_id) on delete restrict,
  check ((revision = 0 and active_version_id is null) or (revision > 0 and active_version_id is not null)),
  check (state = 'active' or active_version_id is null)
);
create unique index memory_entries_active_key
  on private.memory_entries(workspace_id, principal_id, namespace, memory_key)
  where state = 'active';
create index memory_entries_active_principal
  on private.memory_entries(workspace_id, principal_id, entry_id)
  where state = 'active';

create table private.memory_versions (
  workspace_id uuid not null,
  entry_id uuid not null,
  version_id uuid not null default gen_random_uuid(),
  principal_id uuid not null,
  revision bigint not null check (revision > 0),
  value_kind text not null check (value_kind in ('language_tag', 'unit_system', 'style')),
  value_ref uuid not null,
  value_bytes integer not null check (value_bytes between 1 and 512),
  value_digest text not null check (value_digest ~ '^[0-9a-f]{64}$'),
  source_lineage jsonb not null default '[]'::jsonb
    check (jsonb_typeof(source_lineage) = 'array' and jsonb_array_length(source_lineage) <= 8
      and octet_length(convert_to(source_lineage::text, 'UTF8')) <= 4096),
  consent_epoch bigint not null check (consent_epoch > 0),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  effective_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  primary key (workspace_id, version_id),
  unique (workspace_id, entry_id, revision),
  unique (workspace_id, entry_id, version_id, principal_id),
  foreign key (workspace_id, entry_id, principal_id)
    references private.memory_entries(workspace_id, entry_id, principal_id) on delete restrict,
  foreign key (workspace_id, principal_id)
    references private.memory_consent(workspace_id, principal_id) on delete restrict,
  check (effective_at >= created_at and expires_at > effective_at
    and expires_at <= effective_at + interval '90 days'),
  check (created_by = principal_id)
);

alter table private.memory_entries
  add constraint memory_entries_active_version_fk
  foreign key (workspace_id, entry_id, active_version_id, principal_id)
  references private.memory_versions(workspace_id, entry_id, version_id, principal_id) on delete restrict;

create table private.context_memory_source_refs (
  workspace_id uuid not null,
  source_version_id uuid not null,
  source_id uuid not null,
  source_kind text not null default 'memory' check (source_kind = 'memory'),
  entry_id uuid not null,
  version_id uuid not null,
  principal_id uuid not null,
  primary key (workspace_id, source_version_id),
  unique (workspace_id, version_id),
  foreign key (workspace_id, source_version_id, source_id, source_kind)
    references private.context_source_versions(workspace_id, source_version_id, source_id, source_kind) on delete restrict,
  foreign key (workspace_id, entry_id, version_id, principal_id)
    references private.memory_versions(workspace_id, entry_id, version_id, principal_id) on delete restrict
);

create table private.memory_audit_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  entry_id uuid,
  principal_id uuid not null,
  event_type text not null check (event_type in ('created', 'updated', 'revoked', 'purge_queued', 'purged')),
  revision bigint,
  access_epoch bigint not null check (access_epoch > 0),
  reason_category text check (reason_category is null or reason_category ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  actor_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  foreign key (workspace_id, entry_id, principal_id)
    references private.memory_entries(workspace_id, entry_id, principal_id) on delete restrict,
  foreign key (workspace_id, principal_id) references public.memberships(workspace_id, user_id) on delete restrict
);

create function private.reject_context_history_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;
create function private.guard_memory_entry_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.workspace_id is distinct from old.workspace_id
     or new.entry_id is distinct from old.entry_id
     or new.principal_id is distinct from old.principal_id
     or new.namespace is distinct from old.namespace
     or new.memory_key is distinct from old.memory_key
     or new.created_at is distinct from old.created_at
     or new.revision < old.revision
     or new.access_epoch < old.access_epoch then
    raise exception 'MEMORY_ENTRY_IDENTITY_OR_EPOCH_INVALID' using errcode = 'P0001';
  end if;
  if (new.active_version_id is distinct from old.active_version_id or new.state is distinct from old.state)
     and new.updated_at <= old.updated_at then
    raise exception 'MEMORY_ENTRY_TIMESTAMP_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create function private.record_memory_consent_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.memory_consent_events(workspace_id, principal_id, consent_epoch, enabled, actor_id)
  values (new.workspace_id, new.principal_id, new.consent_epoch, new.enabled, new.changed_by);
  return new;
end
$$;

create trigger context_turn_versions_append_only
  before update or delete on private.context_turn_versions
  for each row execute function private.reject_context_history_change();
create trigger context_turn_source_refs_append_only
  before update or delete on private.context_turn_source_refs
  for each row execute function private.reject_context_history_change();
create trigger memory_versions_append_only
  before update or delete on private.memory_versions
  for each row execute function private.reject_context_history_change();
create trigger context_memory_source_refs_append_only
  before update or delete on private.context_memory_source_refs
  for each row execute function private.reject_context_history_change();
create trigger memory_consent_events_append_only
  before update or delete on private.memory_consent_events
  for each row execute function private.reject_context_history_change();
create trigger memory_audit_events_append_only
  before update or delete on private.memory_audit_events
  for each row execute function private.reject_context_history_change();
create trigger memory_entry_guard
  before update on private.memory_entries
  for each row execute function private.guard_memory_entry_update();
create trigger memory_consent_audit_insert
  after insert or update on private.memory_consent
  for each row execute function private.record_memory_consent_change();

alter table private.context_conversations enable row level security;
alter table private.context_turn_versions enable row level security;
alter table private.context_turn_source_refs enable row level security;
alter table private.memory_consent enable row level security;
alter table private.memory_consent_events enable row level security;
alter table private.memory_entries enable row level security;
alter table private.memory_versions enable row level security;
alter table private.context_memory_source_refs enable row level security;
alter table private.memory_audit_events enable row level security;
revoke all on private.context_conversations, private.context_turn_versions, private.context_turn_source_refs,
  private.memory_consent, private.memory_consent_events, private.memory_entries,
  private.memory_versions, private.context_memory_source_refs, private.memory_audit_events
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.reject_context_history_change() from public, anon, authenticated;
revoke all on function private.guard_memory_entry_update() from public, anon, authenticated;
revoke all on function private.record_memory_consent_change() from public, anon, authenticated;

grant select, insert, update on private.context_conversations, private.memory_consent,
  private.memory_entries to noitra_rpc_owner;
grant select, insert on private.context_turn_versions, private.context_turn_source_refs,
  private.memory_consent_events, private.memory_versions, private.context_memory_source_refs,
  private.memory_audit_events to noitra_rpc_owner;
grant select on private.context_source_versions to noitra_rpc_owner;
