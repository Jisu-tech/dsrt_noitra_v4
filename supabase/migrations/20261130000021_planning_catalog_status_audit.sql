-- N4-05 live recipe catalog status transitions must retain an actor and reason.
-- The original catalog migrations recorded revocations only; activation and
-- deactivation need the same append-only audit trail.

alter table private.planning_catalog_live_status
  add column last_transition_reason_code text
    check (last_transition_reason_code is null or last_transition_reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$');
alter table private.planning_recipe_live_status
  add column last_transition_reason_code text
    check (last_transition_reason_code is null or last_transition_reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$');
alter table private.planning_template_live_status
  add column last_transition_reason_code text
    check (last_transition_reason_code is null or last_transition_reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$');

create table private.planning_catalog_control_events (
  control_event_id uuid primary key default gen_random_uuid(),
  entity_kind text not null check (entity_kind in ('catalog', 'recipe', 'template')),
  entity_revision_id uuid not null,
  revision text not null check (length(revision) between 1 and 128),
  prior_status text not null check (prior_status in ('inactive', 'active')),
  resulting_status text not null check (resulting_status in ('inactive', 'active', 'revoked')),
  epoch bigint not null check (epoch > 1),
  actor_id uuid not null references auth.users(id) on delete restrict,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  changed_at timestamptz not null,
  unique (entity_kind, entity_revision_id, epoch),
  check (prior_status <> resulting_status)
);

create function private.record_planning_catalog_control_event()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_kind text;
  v_revision_id uuid;
  v_revision text;
  v_event_epoch bigint;
begin
  if new.status is not distinct from old.status then return new; end if;

  if tg_table_name = 'planning_catalog_live_status' then
    v_kind := 'catalog';
    v_revision_id := new.catalog_revision_id;
    select c.revision into v_revision from private.planning_catalog_revisions c
     where c.catalog_revision_id = v_revision_id;
  elsif tg_table_name = 'planning_recipe_live_status' then
    v_kind := 'recipe';
    v_revision_id := new.recipe_revision_id;
    select r.revision into v_revision from private.planning_recipe_revisions r
     where r.recipe_revision_id = v_revision_id;
  elsif tg_table_name = 'planning_template_live_status' then
    v_kind := 'template';
    v_revision_id := new.template_revision_id;
    select t.revision into v_revision from private.planning_template_revisions t
     where t.template_revision_id = v_revision_id;
  else
    raise exception 'PLANNING_STATUS_ENTITY_INVALID' using errcode = 'P0001';
  end if;

  if v_revision is null or new.changed_by is null or new.last_transition_reason_code is null then
    raise exception 'PLANNING_STATUS_AUDIT_FIELDS_REQUIRED' using errcode = 'P0001';
  end if;

  v_event_epoch := new.epoch;
  insert into private.planning_catalog_control_events(entity_kind, entity_revision_id, revision,
    prior_status, resulting_status, epoch, actor_id, reason_code, changed_at)
  values (v_kind, v_revision_id, v_revision, old.status, new.status, v_event_epoch,
    new.changed_by, new.last_transition_reason_code, new.changed_at);
  return new;
end
$$;

create or replace function private.guard_planning_catalog_status_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.catalog_revision_id is distinct from old.catalog_revision_id
     or new.epoch <> old.epoch + 1
     or new.changed_at <= old.changed_at
     or new.status is not distinct from old.status
     or old.status = 'revoked'
     or (new.status = 'revoked' and (new.changed_by is null or new.reason_code is null))
     or (new.status <> 'revoked' and new.reason_code is not null)
     or new.changed_by is null
     or new.last_transition_reason_code is null then
    raise exception 'PLANNING_STATUS_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;

create or replace function private.guard_planning_recipe_status_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.recipe_revision_id is distinct from old.recipe_revision_id
     or new.epoch <> old.epoch + 1
     or new.changed_at <= old.changed_at
     or new.status is not distinct from old.status
     or old.status = 'revoked'
     or (new.status = 'revoked' and (new.changed_by is null or new.reason_code is null))
     or (new.status <> 'revoked' and new.reason_code is not null)
     or new.changed_by is null
     or new.last_transition_reason_code is null then
    raise exception 'PLANNING_STATUS_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;

create or replace function private.guard_planning_template_status_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.template_revision_id is distinct from old.template_revision_id
     or new.epoch <> old.epoch + 1
     or new.changed_at <= old.changed_at
     or new.status is not distinct from old.status
     or old.status = 'revoked'
     or (new.status = 'revoked' and (new.changed_by is null or new.reason_code is null))
     or (new.status <> 'revoked' and new.reason_code is not null)
     or new.changed_by is null
     or new.last_transition_reason_code is null then
    raise exception 'PLANNING_STATUS_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;

create trigger planning_catalog_control_audit after update of status on private.planning_catalog_live_status
  for each row when (new.status is distinct from old.status)
  execute function private.record_planning_catalog_control_event();
create trigger planning_recipe_control_audit after update of status on private.planning_recipe_live_status
  for each row when (new.status is distinct from old.status)
  execute function private.record_planning_catalog_control_event();
create trigger planning_template_control_audit after update of status on private.planning_template_live_status
  for each row when (new.status is distinct from old.status)
  execute function private.record_planning_catalog_control_event();

create trigger planning_catalog_control_events_append_only before update or delete on private.planning_catalog_control_events
  for each row execute function private.reject_planning_catalog_change();
alter table private.planning_catalog_control_events enable row level security;
revoke all on private.planning_catalog_control_events from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.record_planning_catalog_control_event() from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.guard_planning_catalog_status_update() from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.guard_planning_recipe_status_update() from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.guard_planning_template_status_update() from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.record_planning_catalog_control_event() owner to noitra_rpc_owner;
alter function private.guard_planning_catalog_status_update() owner to noitra_rpc_owner;
alter function private.guard_planning_recipe_status_update() owner to noitra_rpc_owner;
alter function private.guard_planning_template_status_update() owner to noitra_rpc_owner;
grant select, insert on private.planning_catalog_control_events to noitra_rpc_owner;
grant usage on schema private to noitra_rpc_owner;
