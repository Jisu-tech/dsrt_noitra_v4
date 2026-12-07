-- N4-05 immutable planning recipe, template, and schema catalogs.
-- Canonical content is retained as bytes and checked against its stored digest.

create table private.planning_catalog_revisions (
  catalog_revision_id uuid primary key default gen_random_uuid(),
  revision text not null unique check (length(revision) between 1 and 128),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  manifest_schema_version integer not null check (manifest_schema_version between 1 and 2147483647),
  manifest jsonb not null check (jsonb_typeof(manifest) = 'object'
    and octet_length(convert_to(manifest::text, 'UTF8')) <= 65536),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 65536),
  created_at timestamptz not null default clock_timestamp(),
  unique (catalog_revision_id, revision),
  check (convert_from(canonical_body, 'UTF8')::jsonb = manifest),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest)
);

create table private.planning_schema_revisions (
  schema_revision_id uuid primary key default gen_random_uuid(),
  schema_ref text not null check (schema_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  revision text not null check (length(revision) between 1 and 128),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  schema_body jsonb not null check (jsonb_typeof(schema_body) = 'object'
    and octet_length(convert_to(schema_body::text, 'UTF8')) <= 32768),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 32768),
  approval_state text not null check (approval_state in ('draft', 'approved', 'rejected')),
  created_at timestamptz not null default clock_timestamp(),
  unique (schema_ref, revision),
  unique (schema_revision_id, schema_ref, revision),
  check (convert_from(canonical_body, 'UTF8')::jsonb = schema_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest)
);

create table private.planning_recipe_revisions (
  recipe_revision_id uuid primary key default gen_random_uuid(),
  catalog_revision_id uuid not null references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  recipe_id text not null check (recipe_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  revision text not null check (length(revision) between 1 and 128),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  approval_state text not null check (approval_state in ('draft', 'approved', 'rejected')),
  recipe_body jsonb not null check (jsonb_typeof(recipe_body) = 'object'
    and octet_length(convert_to(recipe_body::text, 'UTF8')) <= 65536),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 65536),
  created_at timestamptz not null default clock_timestamp(),
  unique (catalog_revision_id, recipe_id, revision),
  unique (recipe_revision_id, catalog_revision_id, revision),
  check (convert_from(canonical_body, 'UTF8')::jsonb = recipe_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest)
);

create table private.planning_recipe_step_revisions (
  recipe_revision_id uuid not null references private.planning_recipe_revisions(recipe_revision_id) on delete restrict,
  step_ref text not null check (step_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:@#/-]{0,191}$'),
  step_kind text not null check (step_kind in ('read_evidence', 'local_transform', 'generate', 'verify', 'render', 'assemble', 'select')),
  schema_revision_id uuid not null references private.planning_schema_revisions(schema_revision_id) on delete restrict,
  step_digest text not null check (step_digest ~ '^[0-9a-f]{64}$'),
  step_body jsonb not null check (jsonb_typeof(step_body) = 'object'
    and octet_length(convert_to(step_body::text, 'UTF8')) <= 16384),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 16384),
  created_at timestamptz not null default clock_timestamp(),
  primary key (recipe_revision_id, step_ref),
  unique (recipe_revision_id, step_ref, schema_revision_id),
  check (convert_from(canonical_body, 'UTF8')::jsonb = step_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = step_digest)
);

create table private.planning_recipe_step_output_schemas (
  recipe_revision_id uuid not null,
  step_ref text not null,
  port text not null check (port ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$'),
  schema_revision_id uuid not null references private.planning_schema_revisions(schema_revision_id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  primary key (recipe_revision_id, step_ref, port),
  foreign key (recipe_revision_id, step_ref)
    references private.planning_recipe_step_revisions(recipe_revision_id, step_ref) on delete restrict
);

create table private.planning_template_revisions (
  template_revision_id uuid primary key default gen_random_uuid(),
  catalog_revision_id uuid not null references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  template_id text not null check (template_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  revision text not null check (length(revision) between 1 and 128),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  approval_state text not null check (approval_state in ('draft', 'approved', 'rejected')),
  template_body jsonb not null check (jsonb_typeof(template_body) = 'object'
    and octet_length(convert_to(template_body::text, 'UTF8')) <= 65536),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 65536),
  created_at timestamptz not null default clock_timestamp(),
  unique (catalog_revision_id, template_id, revision),
  unique (template_revision_id, catalog_revision_id, revision),
  check (convert_from(canonical_body, 'UTF8')::jsonb = template_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest)
);

create table private.planning_template_live_status (
  template_revision_id uuid primary key references private.planning_template_revisions(template_revision_id) on delete restrict,
  status text not null check (status in ('inactive', 'active', 'revoked')),
  epoch bigint not null default 1 check (epoch > 0),
  changed_at timestamptz not null default clock_timestamp(),
  changed_by uuid references auth.users(id) on delete restrict,
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  check ((status = 'revoked' and changed_by is not null and reason_code is not null)
      or (status <> 'revoked' and reason_code is null))
);

create table private.planning_template_status_events (
  template_revision_id uuid not null references private.planning_template_revisions(template_revision_id) on delete restrict,
  epoch bigint not null check (epoch > 0),
  prior_status text not null check (prior_status in ('inactive', 'active')),
  resulting_status text not null check (resulting_status in ('inactive', 'revoked')),
  actor_id uuid not null references auth.users(id) on delete restrict,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  changed_at timestamptz not null default clock_timestamp(),
  primary key (template_revision_id, epoch)
);

create table private.planning_catalog_live_status (
  catalog_revision_id uuid primary key references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  status text not null check (status in ('inactive', 'active', 'revoked')),
  epoch bigint not null default 1 check (epoch > 0),
  changed_at timestamptz not null default clock_timestamp(),
  changed_by uuid references auth.users(id) on delete restrict,
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  check ((status = 'revoked' and changed_by is not null and reason_code is not null)
      or (status <> 'revoked' and reason_code is null))
);

create table private.planning_catalog_status_events (
  catalog_revision_id uuid not null references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  epoch bigint not null check (epoch > 0),
  prior_status text not null check (prior_status in ('inactive', 'active')),
  resulting_status text not null check (resulting_status in ('inactive', 'revoked')),
  actor_id uuid not null references auth.users(id) on delete restrict,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  changed_at timestamptz not null default clock_timestamp(),
  primary key (catalog_revision_id, epoch)
);

create table private.planning_recipe_live_status (
  recipe_revision_id uuid primary key references private.planning_recipe_revisions(recipe_revision_id) on delete restrict,
  status text not null check (status in ('inactive', 'active', 'revoked')),
  epoch bigint not null default 1 check (epoch > 0),
  changed_at timestamptz not null default clock_timestamp(),
  changed_by uuid references auth.users(id) on delete restrict,
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  check ((status = 'revoked' and changed_by is not null and reason_code is not null)
      or (status <> 'revoked' and reason_code is null))
);

create table private.planning_recipe_status_events (
  recipe_revision_id uuid not null references private.planning_recipe_revisions(recipe_revision_id) on delete restrict,
  epoch bigint not null check (epoch > 0),
  prior_status text not null check (prior_status in ('inactive', 'active')),
  resulting_status text not null check (resulting_status in ('inactive', 'revoked')),
  actor_id uuid not null references auth.users(id) on delete restrict,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  changed_at timestamptz not null default clock_timestamp(),
  primary key (recipe_revision_id, epoch)
);

create function private.initialize_planning_catalog_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.planning_catalog_live_status(catalog_revision_id, status)
  values (new.catalog_revision_id, 'inactive');
  return new;
end
$$;

create function private.initialize_planning_recipe_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.planning_recipe_live_status(recipe_revision_id, status)
  values (new.recipe_revision_id, 'inactive');
  return new;
end
$$;

create function private.initialize_planning_template_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.planning_template_live_status(template_revision_id, status)
  values (new.template_revision_id, 'inactive');
  return new;
end
$$;

create function private.reject_planning_catalog_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;

create function private.guard_planning_catalog_status_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.catalog_revision_id is distinct from old.catalog_revision_id
     or new.epoch <> old.epoch + 1
     or new.changed_at <= old.changed_at
     or (new.status = 'revoked' and old.status = 'revoked')
     or (old.status = 'revoked' and new.status <> 'revoked')
     or (new.status = 'revoked' and (new.changed_by is null or new.reason_code is null))
     or (new.status <> 'revoked' and new.reason_code is not null) then
    raise exception 'PLANNING_STATUS_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;

create function private.guard_planning_recipe_status_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.recipe_revision_id is distinct from old.recipe_revision_id
     or new.epoch <> old.epoch + 1
     or new.changed_at <= old.changed_at
     or (new.status = 'revoked' and old.status = 'revoked')
     or (old.status = 'revoked' and new.status <> 'revoked')
     or (new.status = 'revoked' and (new.changed_by is null or new.reason_code is null))
     or (new.status <> 'revoked' and new.reason_code is not null) then
    raise exception 'PLANNING_STATUS_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;

create function private.guard_planning_template_status_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.template_revision_id is distinct from old.template_revision_id
     or new.epoch <> old.epoch + 1
     or new.changed_at <= old.changed_at
     or (new.status = 'revoked' and old.status = 'revoked')
     or (old.status = 'revoked' and new.status <> 'revoked')
     or (new.status = 'revoked' and (new.changed_by is null or new.reason_code is null))
     or (new.status <> 'revoked' and new.reason_code is not null) then
    raise exception 'PLANNING_STATUS_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;

create function private.record_planning_catalog_revocation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'revoked' then
    insert into private.planning_catalog_status_events(catalog_revision_id, epoch, prior_status,
      resulting_status, actor_id, reason_code, changed_at)
    values (new.catalog_revision_id, new.epoch, old.status, 'revoked', new.changed_by, new.reason_code, new.changed_at);
  end if;
  return new;
end
$$;

create function private.record_planning_recipe_revocation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'revoked' then
    insert into private.planning_recipe_status_events(recipe_revision_id, epoch, prior_status,
      resulting_status, actor_id, reason_code, changed_at)
    values (new.recipe_revision_id, new.epoch, old.status, 'revoked', new.changed_by, new.reason_code, new.changed_at);
  end if;
  return new;
end
$$;

create function private.record_planning_template_revocation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'revoked' then
    insert into private.planning_template_status_events(template_revision_id, epoch, prior_status,
      resulting_status, actor_id, reason_code, changed_at)
    values (new.template_revision_id, new.epoch, old.status, 'revoked', new.changed_by, new.reason_code, new.changed_at);
  end if;
  return new;
end
$$;

create trigger planning_catalog_status_initialize after insert on private.planning_catalog_revisions
  for each row execute function private.initialize_planning_catalog_status();
create trigger planning_recipe_status_initialize after insert on private.planning_recipe_revisions
  for each row execute function private.initialize_planning_recipe_status();
create trigger planning_template_status_initialize after insert on private.planning_template_revisions
  for each row execute function private.initialize_planning_template_status();
create trigger planning_catalog_revisions_append_only before update or delete on private.planning_catalog_revisions
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_schema_revisions_append_only before update or delete on private.planning_schema_revisions
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_recipe_revisions_append_only before update or delete on private.planning_recipe_revisions
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_recipe_step_revisions_append_only before update or delete on private.planning_recipe_step_revisions
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_recipe_step_output_schemas_append_only before update or delete on private.planning_recipe_step_output_schemas
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_template_revisions_append_only before update or delete on private.planning_template_revisions
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_catalog_status_events_append_only before update or delete on private.planning_catalog_status_events
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_recipe_status_events_append_only before update or delete on private.planning_recipe_status_events
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_template_status_events_append_only before update or delete on private.planning_template_status_events
  for each row execute function private.reject_planning_catalog_change();
create trigger planning_catalog_status_guard before update on private.planning_catalog_live_status
  for each row execute function private.guard_planning_catalog_status_update();
create trigger planning_recipe_status_guard before update on private.planning_recipe_live_status
  for each row execute function private.guard_planning_recipe_status_update();
create trigger planning_template_status_guard before update on private.planning_template_live_status
  for each row execute function private.guard_planning_template_status_update();
create trigger planning_catalog_revocation_audit after update on private.planning_catalog_live_status
  for each row when (new.status = 'revoked') execute function private.record_planning_catalog_revocation();
create trigger planning_recipe_revocation_audit after update on private.planning_recipe_live_status
  for each row when (new.status = 'revoked') execute function private.record_planning_recipe_revocation();
create trigger planning_template_revocation_audit after update on private.planning_template_live_status
  for each row when (new.status = 'revoked') execute function private.record_planning_template_revocation();

alter table private.planning_catalog_revisions enable row level security;
alter table private.planning_schema_revisions enable row level security;
alter table private.planning_recipe_revisions enable row level security;
alter table private.planning_recipe_step_revisions enable row level security;
alter table private.planning_recipe_step_output_schemas enable row level security;
alter table private.planning_template_revisions enable row level security;
alter table private.planning_catalog_live_status enable row level security;
alter table private.planning_catalog_status_events enable row level security;
alter table private.planning_recipe_live_status enable row level security;
alter table private.planning_recipe_status_events enable row level security;
alter table private.planning_template_live_status enable row level security;
alter table private.planning_template_status_events enable row level security;
revoke all on private.planning_catalog_revisions, private.planning_schema_revisions,
  private.planning_recipe_revisions, private.planning_recipe_step_revisions,
  private.planning_recipe_step_output_schemas,
  private.planning_template_revisions, private.planning_catalog_live_status,
  private.planning_catalog_status_events, private.planning_recipe_live_status,
  private.planning_recipe_status_events, private.planning_template_live_status,
  private.planning_template_status_events
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.initialize_planning_catalog_status() from public, anon, authenticated;
revoke all on function private.initialize_planning_recipe_status() from public, anon, authenticated;
revoke all on function private.initialize_planning_template_status() from public, anon, authenticated;
revoke all on function private.reject_planning_catalog_change() from public, anon, authenticated;
revoke all on function private.guard_planning_catalog_status_update() from public, anon, authenticated;
revoke all on function private.guard_planning_recipe_status_update() from public, anon, authenticated;
revoke all on function private.guard_planning_template_status_update() from public, anon, authenticated;
revoke all on function private.record_planning_catalog_revocation() from public, anon, authenticated;
revoke all on function private.record_planning_recipe_revocation() from public, anon, authenticated;
revoke all on function private.record_planning_template_revocation() from public, anon, authenticated;

alter function private.initialize_planning_catalog_status() owner to noitra_rpc_owner;
alter function private.initialize_planning_recipe_status() owner to noitra_rpc_owner;
alter function private.initialize_planning_template_status() owner to noitra_rpc_owner;
alter function private.record_planning_catalog_revocation() owner to noitra_rpc_owner;
alter function private.record_planning_recipe_revocation() owner to noitra_rpc_owner;
alter function private.record_planning_template_revocation() owner to noitra_rpc_owner;

grant usage on schema private to noitra_rpc_owner, noitra_worker;
grant select on private.planning_catalog_revisions, private.planning_schema_revisions,
  private.planning_recipe_revisions, private.planning_recipe_step_revisions,
  private.planning_recipe_step_output_schemas,
  private.planning_template_revisions, private.planning_catalog_live_status,
  private.planning_catalog_status_events, private.planning_recipe_live_status,
  private.planning_recipe_status_events, private.planning_template_live_status,
  private.planning_template_status_events to noitra_rpc_owner;
grant select, insert, update on private.planning_catalog_live_status,
  private.planning_recipe_live_status, private.planning_template_live_status to noitra_rpc_owner;
grant insert on private.planning_catalog_revisions, private.planning_schema_revisions,
  private.planning_recipe_revisions, private.planning_recipe_step_revisions,
  private.planning_recipe_step_output_schemas,
  private.planning_template_revisions, private.planning_catalog_status_events,
  private.planning_recipe_status_events, private.planning_template_status_events to noitra_rpc_owner;
