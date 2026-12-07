-- N4-03 assessment policy and taxonomy manifests.
-- Policy content remains in the canonical N4-01 policy_revisions table. This
-- migration adds explicit schema metadata and a separate, attributable live
-- revocation record; immutable policy rows are never edited to revoke them.

alter table public.policy_revisions
  add column manifest_schema_version integer not null default 1
    check (manifest_schema_version between 1 and 2147483647);

create table public.assessment_taxonomy_revisions (
  id uuid primary key default gen_random_uuid(),
  revision text not null unique check (length(revision) between 1 and 128),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  manifest_schema_version integer not null check (manifest_schema_version between 1 and 2147483647),
  manifest jsonb not null check (jsonb_typeof(manifest) = 'object'),
  created_at timestamptz not null default clock_timestamp()
);

create table public.assessment_policy_live_status (
  policy_revision_id uuid primary key
    references public.policy_revisions(id) on delete restrict,
  status text not null check (status in ('active', 'inactive', 'revoked')),
  epoch bigint not null default 1 check (epoch > 0),
  changed_at timestamptz not null default clock_timestamp(),
  changed_by uuid references auth.users(id) on delete restrict,
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  check ((status = 'revoked' and changed_by is not null and reason_code is not null)
      or (status <> 'revoked' and reason_code is null))
);

create table public.assessment_policy_status_events (
  policy_revision_id uuid not null
    references public.policy_revisions(id) on delete restrict,
  epoch bigint not null check (epoch > 0),
  prior_status text not null check (prior_status in ('active', 'inactive')),
  resulting_status text not null check (resulting_status in ('inactive', 'revoked')),
  actor_id uuid not null references auth.users(id) on delete restrict,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  changed_at timestamptz not null default clock_timestamp(),
  primary key (policy_revision_id, epoch)
);

insert into public.assessment_policy_live_status(policy_revision_id, status)
select id, case when state = 'approved' then 'active' else 'inactive' end
from public.policy_revisions;

create function private.initialize_assessment_policy_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.assessment_policy_live_status(policy_revision_id, status)
  values (new.id, case when new.state = 'approved' then 'active' else 'inactive' end);
  return new;
end
$$;

create trigger policy_revision_assessment_status
  after insert on public.policy_revisions
  for each row execute function private.initialize_assessment_policy_status();

create function private.reject_assessment_policy_status_event_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;

create trigger assessment_policy_status_events_append_only
  before update or delete on public.assessment_policy_status_events
  for each row execute function private.reject_assessment_policy_status_event_change();
create trigger assessment_taxonomy_revisions_append_only
  before update or delete on public.assessment_taxonomy_revisions
  for each row execute function private.reject_append_only_change();

create function private.revoke_assessment_policy(
  p_policy_revision_id uuid,
  p_actor_id uuid,
  p_reason_code text
)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v_status public.assessment_policy_live_status%rowtype;
  v_epoch bigint;
begin
  if p_policy_revision_id is null or p_actor_id is null
     or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  perform 1 from public.policy_revisions where id = p_policy_revision_id;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select * into v_status
    from public.assessment_policy_live_status
    where policy_revision_id = p_policy_revision_id
    for update;
  if not found then raise exception 'POLICY_STATUS_UNAVAILABLE' using errcode = 'P0001'; end if;
  if v_status.status = 'revoked' then return v_status.epoch; end if;

  v_epoch := v_status.epoch + 1;
  update public.assessment_policy_live_status
     set status = 'revoked', epoch = v_epoch, changed_at = clock_timestamp(),
         changed_by = p_actor_id, reason_code = p_reason_code
   where policy_revision_id = p_policy_revision_id;
  insert into public.assessment_policy_status_events(
    policy_revision_id, epoch, prior_status, resulting_status, actor_id, reason_code
  ) values (
    p_policy_revision_id, v_epoch, v_status.status, 'revoked', p_actor_id, p_reason_code
  );
  return v_epoch;
end
$$;

alter table public.assessment_taxonomy_revisions enable row level security;
alter table public.assessment_policy_live_status enable row level security;
alter table public.assessment_policy_status_events enable row level security;
revoke all on public.assessment_taxonomy_revisions,
  public.assessment_policy_live_status,
  public.assessment_policy_status_events from public, anon, authenticated;
revoke all on function private.initialize_assessment_policy_status() from public, anon, authenticated;
revoke all on function private.reject_assessment_policy_status_event_change() from public, anon, authenticated;
revoke all on function private.revoke_assessment_policy(uuid, uuid, text) from public, anon, authenticated;

grant usage on schema public, private to noitra_rpc_owner, noitra_worker;
grant select, insert on public.assessment_taxonomy_revisions to noitra_rpc_owner;
grant select on public.assessment_taxonomy_revisions, public.assessment_policy_live_status,
  public.assessment_policy_status_events, public.policy_revisions to noitra_rpc_owner;
grant execute on function private.revoke_assessment_policy(uuid, uuid, text) to noitra_worker;
