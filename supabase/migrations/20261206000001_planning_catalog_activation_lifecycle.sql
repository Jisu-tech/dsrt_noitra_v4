begin;

-- Owner-reviewed transitions are one atomic operation over the catalog and all
-- of its approved recipes/templates. The request row is the idempotency key;
-- status events remain the per-entity append-only audit trail.
create table private.planning_catalog_transition_requests (
  request_id uuid primary key,
  request_digest text not null check (request_digest ~ '^[0-9a-f]{64}$'),
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  actor_id uuid not null references auth.users(id) on delete restrict,
  catalog_revision_id uuid not null references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  catalog_revision text not null check (length(catalog_revision) between 1 and 128),
  catalog_digest text not null check (catalog_digest ~ '^[0-9a-f]{64}$'),
  action text not null check (action in ('activate', 'deactivate', 'revoke')),
  expected_catalog_epoch bigint not null check (expected_catalog_epoch > 0),
  resulting_catalog_epoch bigint not null check (resulting_catalog_epoch = expected_catalog_epoch + 1),
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  recipe_count integer not null check (recipe_count between 1 and 128),
  template_count integer not null check (template_count between 0 and 768),
  created_at timestamptz not null default clock_timestamp(),
  unique (catalog_revision_id, resulting_catalog_epoch)
);

create trigger planning_catalog_transition_requests_append_only
  before update or delete on private.planning_catalog_transition_requests
  for each row execute function private.reject_planning_catalog_change();
alter table private.planning_catalog_transition_requests enable row level security;
alter table private.planning_catalog_transition_requests force row level security;
revoke all on private.planning_catalog_transition_requests from public, anon, authenticated,
  noitra_web, noitra_worker, noitra_registry_scanner, noitra_registry_publisher;
grant select, insert on private.planning_catalog_transition_requests to noitra_rpc_owner;

alter table private.planning_catalog_control_events
  add column request_id uuid references private.planning_catalog_transition_requests(request_id) on delete restrict;
create unique index planning_catalog_control_events_request_entity_uq
  on private.planning_catalog_control_events(request_id, entity_kind, entity_revision_id)
  where request_id is not null;

set local role noitra_rpc_owner;
create or replace function private.record_planning_catalog_control_event()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_kind text;
  v_revision_id uuid;
  v_catalog_revision_id uuid;
  v_revision text;
  v_request private.planning_catalog_transition_requests%rowtype;
  v_request_id uuid;
  v_target_status text;
begin
  if new.status is not distinct from old.status then return new; end if;

  if tg_table_name = 'planning_catalog_live_status' then
    v_kind := 'catalog';
    v_revision_id := new.catalog_revision_id;
    v_catalog_revision_id := new.catalog_revision_id;
    select c.revision into v_revision from private.planning_catalog_revisions c
     where c.catalog_revision_id = v_revision_id;
  elsif tg_table_name = 'planning_recipe_live_status' then
    v_kind := 'recipe';
    v_revision_id := new.recipe_revision_id;
    select r.catalog_revision_id, r.revision into v_catalog_revision_id, v_revision
      from private.planning_recipe_revisions r where r.recipe_revision_id = v_revision_id;
  elsif tg_table_name = 'planning_template_live_status' then
    v_kind := 'template';
    v_revision_id := new.template_revision_id;
    select t.catalog_revision_id, t.revision into v_catalog_revision_id, v_revision
      from private.planning_template_revisions t where t.template_revision_id = v_revision_id;
  else
    raise exception 'PLANNING_STATUS_ENTITY_INVALID' using errcode = 'P0001';
  end if;

  v_request_id := nullif(pg_catalog.current_setting('noitra.planning_catalog_transition_request_id', true), '')::uuid;
  if v_revision is null or v_catalog_revision_id is null or v_request_id is null
     or new.changed_by is null or new.last_transition_reason_code is null then
    raise exception 'PLANNING_STATUS_AUDIT_FIELDS_REQUIRED' using errcode = 'P0001';
  end if;

  select r.* into v_request from private.planning_catalog_transition_requests r
   where r.request_id = v_request_id;
  v_target_status := case v_request.action
    when 'activate' then 'active'
    when 'deactivate' then 'inactive'
    when 'revoke' then 'revoked'
    else null
  end;
  if v_request.request_id is null or v_request.catalog_revision_id <> v_catalog_revision_id
     or v_request.actor_id <> new.changed_by or v_request.reason_code <> new.last_transition_reason_code
     or v_target_status is distinct from new.status then
    raise exception 'PLANNING_STATUS_REQUEST_BINDING_INVALID' using errcode = 'P0001';
  end if;

  insert into private.planning_catalog_control_events(request_id, entity_kind, entity_revision_id, revision,
    prior_status, resulting_status, epoch, actor_id, reason_code, changed_at)
  values (v_request_id, v_kind, v_revision_id, v_revision, old.status, new.status, new.epoch,
    new.changed_by, new.last_transition_reason_code, new.changed_at);
  return new;
end
$$;
reset role;

create function private.transition_reviewed_planning_catalog_v1(
  p_actor_id uuid,
  p_workspace_id uuid,
  p_catalog_revision_id uuid,
  p_catalog_digest text,
  p_expected_catalog_epoch bigint,
  p_request_id uuid,
  p_action text,
  p_reason_code text,
  p_confirmation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_catalog private.planning_catalog_revisions%rowtype;
  v_status private.planning_catalog_live_status%rowtype;
  v_existing private.planning_catalog_transition_requests%rowtype;
  v_request_digest text;
  v_target_status text;
  v_required_status text;
  v_reason text;
  v_catalog_epoch bigint;
  v_recipe_count integer;
  v_template_count integer;
  v_changed integer;
  v_changed_at timestamptz;
  v_result jsonb;
begin
  if p_actor_id is null or p_workspace_id is null or p_catalog_revision_id is null
     or p_catalog_digest is null or p_catalog_digest !~ '^[0-9a-f]{64}$' or p_expected_catalog_epoch is null
     or p_expected_catalog_epoch < 1 or p_request_id is null
     or p_action is null or p_action not in ('activate', 'deactivate', 'revoke')
     or coalesce(p_reason_code, '') !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'PLANNING_CATALOG_TRANSITION_INVALID' using errcode = 'P0001';
  end if;

  if p_confirmation is distinct from (case p_action
       when 'activate' then 'I_REVIEWED_AND_APPROVE_CATALOG_ACTIVATION'
       when 'deactivate' then 'I_REVIEWED_AND_APPROVE_CATALOG_DEACTIVATION'
       when 'revoke' then 'I_REVIEWED_AND_APPROVE_CATALOG_REVOCATION'
       else null
     end) then
    raise exception 'PLANNING_CATALOG_TRANSITION_CONFIRMATION_REQUIRED' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.memberships m join public.workspaces w on w.id = m.workspace_id
     where m.workspace_id = p_workspace_id and m.user_id = p_actor_id
       and m.role = 'owner' and m.state = 'active' and w.state = 'active'
  ) then
    raise exception 'PLANNING_CATALOG_TRANSITION_FORBIDDEN' using errcode = 'P0001';
  end if;

  v_target_status := case p_action when 'activate' then 'active' when 'deactivate' then 'inactive' else 'revoked' end;
  v_required_status := case p_action when 'activate' then 'inactive' when 'deactivate' then 'active' else null end;
  v_reason := p_reason_code;
  v_request_digest := pg_catalog.encode(extensions.digest(pg_catalog.convert_to(
    pg_catalog.jsonb_build_object('actorId', p_actor_id, 'workspaceId', p_workspace_id,
      'catalogRevisionId', p_catalog_revision_id, 'catalogDigest', p_catalog_digest,
      'expectedCatalogEpoch', p_expected_catalog_epoch, 'action', p_action,
      'reasonCode', p_reason_code)::text, 'UTF8'), 'sha256'), 'hex');

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('noitra:planning-catalog-transition:' || p_request_id::text, 0));
  select * into v_existing from private.planning_catalog_transition_requests r
   where r.request_id = p_request_id for share;
  if found then
    if v_existing.request_digest <> v_request_digest then
      raise exception 'PLANNING_CATALOG_TRANSITION_REQUEST_CONFLICT' using errcode = 'P0001';
    end if;
    return pg_catalog.jsonb_build_object('schemaVersion', 1, 'status', 'replayed',
      'requestId', v_existing.request_id, 'catalogRevisionId', v_existing.catalog_revision_id,
      'catalogRevision', v_existing.catalog_revision, 'catalogDigest', v_existing.catalog_digest,
      'action', v_existing.action, 'catalogEpoch', v_existing.resulting_catalog_epoch,
      'recipeCount', v_existing.recipe_count, 'templateCount', v_existing.template_count);
  end if;

  select c.* into v_catalog from private.planning_catalog_revisions c
   where c.catalog_revision_id = p_catalog_revision_id and c.digest = p_catalog_digest for share;
  if not found then
    raise exception 'PLANNING_CATALOG_TRANSITION_CATALOG_MISMATCH' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from private.planning_catalog_import_reviews r
     where r.catalog_revision_id = p_catalog_revision_id and r.catalog_revision = v_catalog.revision
       and r.catalog_digest = p_catalog_digest and r.workspace_id = p_workspace_id
  ) then
    raise exception 'PLANNING_CATALOG_TRANSITION_REVIEW_REQUIRED' using errcode = 'P0001';
  end if;

  select s.* into v_status from private.planning_catalog_live_status s
   where s.catalog_revision_id = p_catalog_revision_id for update;
  if not found then
    raise exception 'PLANNING_CATALOG_TRANSITION_STATUS_MISSING' using errcode = 'P0001';
  end if;
  if v_status.epoch <> p_expected_catalog_epoch then
    raise exception 'PLANNING_CATALOG_TRANSITION_STALE' using errcode = 'P0001';
  end if;
  if v_status.status = 'revoked' or (v_required_status is not null and v_status.status <> v_required_status) then
    raise exception 'PLANNING_CATALOG_TRANSITION_STATE_INVALID' using errcode = 'P0001';
  end if;

  select count(*)::integer into v_recipe_count
    from private.planning_recipe_revisions r where r.catalog_revision_id = p_catalog_revision_id;
  select count(*)::integer into v_template_count
    from private.planning_template_revisions t where t.catalog_revision_id = p_catalog_revision_id;
  if v_recipe_count < 1 or v_recipe_count > 128 or v_template_count > 768
     or pg_catalog.jsonb_typeof(v_catalog.manifest->'recipes') <> 'array'
     or pg_catalog.jsonb_array_length(v_catalog.manifest->'recipes') <> v_recipe_count
     or exists (select 1 from private.planning_recipe_revisions r
       where r.catalog_revision_id = p_catalog_revision_id and r.approval_state <> 'approved')
     or exists (select 1 from private.planning_template_revisions t
       where t.catalog_revision_id = p_catalog_revision_id and t.approval_state <> 'approved')
     or exists (select 1 from private.planning_recipe_step_revisions s
       join private.planning_recipe_revisions r on r.recipe_revision_id = s.recipe_revision_id
       join private.planning_schema_revisions sc on sc.schema_revision_id = s.schema_revision_id
       where r.catalog_revision_id = p_catalog_revision_id and sc.approval_state <> 'approved') then
    raise exception 'PLANNING_CATALOG_TRANSITION_CONTENT_UNAPPROVED' using errcode = 'P0001';
  end if;

  if exists (select 1 from private.planning_recipe_live_status s
      join private.planning_recipe_revisions r using (recipe_revision_id)
      where r.catalog_revision_id = p_catalog_revision_id
        and (s.status = 'revoked' or (v_required_status is not null and s.status <> v_required_status)))
     or exists (select 1 from private.planning_template_live_status s
      join private.planning_template_revisions t using (template_revision_id)
      where t.catalog_revision_id = p_catalog_revision_id
        and (s.status = 'revoked' or (v_required_status is not null and s.status <> v_required_status))) then
    raise exception 'PLANNING_CATALOG_TRANSITION_STATE_INVALID' using errcode = 'P0001';
  end if;

  insert into private.planning_catalog_transition_requests(request_id, request_digest, workspace_id, actor_id,
    catalog_revision_id, catalog_revision, catalog_digest, action, expected_catalog_epoch,
    resulting_catalog_epoch, reason_code, recipe_count, template_count)
  values (p_request_id, v_request_digest, p_workspace_id, p_actor_id,
    p_catalog_revision_id, v_catalog.revision, p_catalog_digest, p_action, p_expected_catalog_epoch,
    p_expected_catalog_epoch + 1, v_reason, v_recipe_count, v_template_count);

  perform pg_catalog.set_config('noitra.planning_catalog_transition_request_id', p_request_id::text, true);
  v_changed_at := pg_catalog.clock_timestamp();
  update private.planning_catalog_live_status s
     set status = v_target_status, epoch = s.epoch + 1,
         changed_at = greatest(v_changed_at, s.changed_at + interval '1 microsecond'),
         changed_by = p_actor_id,
         reason_code = case when v_target_status = 'revoked' then v_reason else null end,
         last_transition_reason_code = v_reason
   where s.catalog_revision_id = p_catalog_revision_id;
  get diagnostics v_changed = row_count;
  if v_changed <> 1 then raise exception 'PLANNING_CATALOG_TRANSITION_WRITE_FAILED' using errcode = 'P0001'; end if;

  update private.planning_recipe_live_status s
     set status = v_target_status, epoch = s.epoch + 1,
         changed_at = greatest(v_changed_at, s.changed_at + interval '1 microsecond'),
         changed_by = p_actor_id,
         reason_code = case when v_target_status = 'revoked' then v_reason else null end,
         last_transition_reason_code = v_reason
    from private.planning_recipe_revisions r
   where s.recipe_revision_id = r.recipe_revision_id and r.catalog_revision_id = p_catalog_revision_id;
  get diagnostics v_changed = row_count;
  if v_changed <> v_recipe_count then raise exception 'PLANNING_CATALOG_TRANSITION_WRITE_FAILED' using errcode = 'P0001'; end if;

  update private.planning_template_live_status s
     set status = v_target_status, epoch = s.epoch + 1,
         changed_at = greatest(v_changed_at, s.changed_at + interval '1 microsecond'),
         changed_by = p_actor_id,
         reason_code = case when v_target_status = 'revoked' then v_reason else null end,
         last_transition_reason_code = v_reason
    from private.planning_template_revisions t
   where s.template_revision_id = t.template_revision_id and t.catalog_revision_id = p_catalog_revision_id;
  get diagnostics v_changed = row_count;
  if v_changed <> v_template_count then raise exception 'PLANNING_CATALOG_TRANSITION_WRITE_FAILED' using errcode = 'P0001'; end if;

  v_catalog_epoch := p_expected_catalog_epoch + 1;
  v_result := pg_catalog.jsonb_build_object('schemaVersion', 1, 'status', 'transitioned',
    'requestId', p_request_id, 'catalogRevisionId', p_catalog_revision_id,
    'catalogRevision', v_catalog.revision, 'catalogDigest', p_catalog_digest,
    'action', p_action, 'catalogEpoch', v_catalog_epoch,
    'recipeCount', v_recipe_count, 'templateCount', v_template_count);
  return v_result;
end
$$;

set local role noitra_rpc_owner;
revoke all on function private.record_planning_catalog_control_event() from public, anon, authenticated,
  noitra_web, noitra_worker, noitra_registry_operator;
reset role;
revoke all on function private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner, noitra_registry_publisher;
alter function private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)
  owner to noitra_rpc_owner;
grant usage on schema private to noitra_rpc_owner, noitra_registry_operator;
set local role noitra_rpc_owner;
grant execute on function private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)
  to noitra_registry_operator;
reset role;

commit;
