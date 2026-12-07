-- Preserve explicit workspace-owner assertions linking a BYOK credential epoch
-- to a provider billing account. This is attribution evidence, never settlement.
begin;

grant references (workspace_id, id) on public.credential_handles to noitra_rpc_owner;
grant select on public.workspaces, public.memberships to noitra_rpc_owner;
grant select (workspace_id, id, owner_id, provider_id, epoch, state)
  on public.credential_handles to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.provider_billing_attributions (
  workspace_id uuid not null,
  attribution_id uuid not null,
  credential_handle_id uuid not null,
  credential_epoch bigint not null check (credential_epoch > 0),
  provider_key text not null check (provider_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  billing_account_ref text not null check (length(billing_account_ref) between 1 and 256
    and billing_account_ref !~ '[[:cntrl:]]'),
  provider_scope_kind text not null check (provider_scope_kind in ('account','organization','project','workspace')),
  provider_scope_ref text not null check (length(provider_scope_ref) between 1 and 256
    and provider_scope_ref !~ '[[:cntrl:]]'),
  assertion_kind text not null default 'workspace_owner_attestation'
    check (assertion_kind = 'workspace_owner_attestation'),
  created_by uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, attribution_id),
  foreign key (workspace_id, credential_handle_id)
    references public.credential_handles(workspace_id, id) on delete restrict
);

create table private.provider_billing_attribution_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  attribution_id uuid not null,
  actor_id uuid not null,
  event_type text not null check (event_type in ('owner_attested','revoked')),
  occurred_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  unique (workspace_id, attribution_id, event_type),
  foreign key (workspace_id, attribution_id)
    references private.provider_billing_attributions(workspace_id, attribution_id) on delete restrict
);

create index provider_billing_attributions_owner_scope
  on private.provider_billing_attributions(workspace_id, created_at desc, attribution_id desc);
create index provider_billing_attributions_credential_epoch
  on private.provider_billing_attributions(workspace_id, credential_handle_id, credential_epoch);
create trigger provider_billing_attributions_append_only
  before update or delete on private.provider_billing_attributions
  for each row execute function private.reject_append_only_change();
create trigger provider_billing_attribution_events_append_only
  before update or delete on private.provider_billing_attribution_events
  for each row execute function private.reject_append_only_change();

alter table private.provider_billing_attributions enable row level security;
alter table private.provider_billing_attribution_events enable row level security;
revoke all on private.provider_billing_attributions, private.provider_billing_attribution_events
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.provider_billing_attributions to noitra_rpc_owner;
grant select, insert on private.provider_billing_attribution_events to noitra_rpc_owner;

create function private.get_provider_billing_attributions_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_handles jsonb;
  v_attributions jsonb;
begin
  if p_actor_id is null or p_workspace_id is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  select m.role into v_role
    from public.memberships m join public.workspaces w on w.id = m.workspace_id
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id
     and m.state = 'active' and w.state = 'active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role <> 'owner' then
    return jsonb_build_object('schemaVersion',1,'canManage',false,'credentialHandles','[]'::jsonb,
      'attributions','[]'::jsonb,'settlementEligible',false);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'credentialHandleId',h.id,'providerKey',h.provider_id,'epoch',h.epoch::text,'state',h.state
    ) order by h.created_at desc,h.id), '[]'::jsonb)
    into v_handles
    from public.credential_handles h
   where h.workspace_id=p_workspace_id and h.state='active' and h.owner_id=p_actor_id;

  select coalesce(jsonb_agg(jsonb_build_object(
      'attributionId',a.attribution_id,'credentialHandleId',a.credential_handle_id,
      'credentialEpoch',a.credential_epoch::text,'providerKey',a.provider_key,
      'billingAccountRef',a.billing_account_ref,'providerScopeKind',a.provider_scope_kind,
      'providerScopeRef',a.provider_scope_ref,'assertionKind',a.assertion_kind,
      'createdAtUtc',to_char(a.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'state',case when exists (
        select 1 from private.provider_billing_attribution_events e
         where e.workspace_id=a.workspace_id and e.attribution_id=a.attribution_id and e.event_type='revoked'
      ) then 'revoked' else 'owner_attested' end,
      'settlementEligible',false
    ) order by a.created_at desc,a.attribution_id desc), '[]'::jsonb)
    into v_attributions
    from (select a.* from private.provider_billing_attributions a
       where a.workspace_id=p_workspace_id
       order by a.created_at desc,a.attribution_id desc limit 100) a;

  return jsonb_build_object('schemaVersion',1,'canManage',true,
    'credentialHandles',v_handles,'attributions',v_attributions,'settlementEligible',false);
end
$$;

create function private.attest_provider_billing_attribution_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid, p_request jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_handle record;
  v_existing private.provider_billing_attributions%rowtype;
  v_attribution_id uuid;
  v_credential_id uuid;
  v_epoch bigint;
  v_account text;
  v_scope_kind text;
  v_scope_ref text;
  v_role text;
begin
  if p_actor_id is null or p_workspace_id is null or jsonb_typeof(p_request) is distinct from 'object'
     or p_request - array['schemaVersion','attributionId','credentialHandleId','credentialEpoch',
       'billingAccountRef','providerScopeKind','providerScopeRef','confirmation']::text[] <> '{}'::jsonb
     or not (p_request ?& array['schemaVersion','attributionId','credentialHandleId','credentialEpoch',
       'billingAccountRef','providerScopeKind','providerScopeRef','confirmation'])
     or p_request->>'schemaVersion' is distinct from '1'
     or p_request->>'attributionId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_request->>'credentialHandleId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or jsonb_typeof(p_request->'schemaVersion') is distinct from 'number'
     or jsonb_typeof(p_request->'attributionId') is distinct from 'string'
     or jsonb_typeof(p_request->'credentialHandleId') is distinct from 'string'
     or jsonb_typeof(p_request->'credentialEpoch') is distinct from 'string'
     or jsonb_typeof(p_request->'billingAccountRef') is distinct from 'string'
     or jsonb_typeof(p_request->'providerScopeKind') is distinct from 'string'
     or jsonb_typeof(p_request->'providerScopeRef') is distinct from 'string'
     or jsonb_typeof(p_request->'confirmation') is distinct from 'string'
     or p_request->>'credentialEpoch' !~ '^[1-9][0-9]{0,18}$'
     or p_request->>'confirmation' is distinct from 'I_CONFIRM_PROVIDER_BILLING_ACCOUNT_OWNERSHIP'
     or length(p_request->>'billingAccountRef') not between 1 and 256
     or (p_request->>'billingAccountRef') ~ '[[:cntrl:]]'
     or p_request->>'providerScopeKind' not in ('account','organization','project','workspace')
     or length(p_request->>'providerScopeRef') not between 1 and 256
     or (p_request->>'providerScopeRef') ~ '[[:cntrl:]]' then
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_INVALID' using errcode='P0001';
  end if;
  if (p_request->>'credentialEpoch')::numeric > 9223372036854775807 then
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_INVALID' using errcode='P0001';
  end if;
  select m.role into v_role from public.memberships m join public.workspaces w on w.id=m.workspace_id
   where m.workspace_id=p_workspace_id and m.user_id=p_actor_id and m.state='active' and w.state='active';
  if v_role is distinct from 'owner' then
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_FORBIDDEN' using errcode='P0001';
  end if;
  v_attribution_id := (p_request->>'attributionId')::uuid;
  v_credential_id := (p_request->>'credentialHandleId')::uuid;
  v_epoch := (p_request->>'credentialEpoch')::bigint;
  v_account := p_request->>'billingAccountRef';
  v_scope_kind := p_request->>'providerScopeKind';
  v_scope_ref := p_request->>'providerScopeRef';

  select h.workspace_id,h.id,h.owner_id,h.provider_id,h.epoch,h.state into v_handle
    from public.credential_handles h
   where h.workspace_id=p_workspace_id and h.id=v_credential_id
   for update;
  if not found or v_handle.state <> 'active' or v_handle.epoch <> v_epoch then
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_CREDENTIAL_STALE' using errcode='P0001';
  end if;
  select * into v_existing from private.provider_billing_attributions a
   where a.workspace_id=p_workspace_id and a.attribution_id=v_attribution_id;
  if found then
    if v_existing.credential_handle_id=v_credential_id and v_existing.credential_epoch=v_epoch
       and v_existing.provider_key=v_handle.provider_id and v_existing.billing_account_ref=v_account
       and v_existing.provider_scope_kind=v_scope_kind and v_existing.provider_scope_ref=v_scope_ref
       and v_existing.created_by=p_actor_id then
      return jsonb_build_object('schemaVersion',1,'attributionId',v_attribution_id,
        'credentialHandleId',v_credential_id,'credentialEpoch',v_epoch::text,
        'providerKey',v_handle.provider_id,'billingAccountRef',v_account,
        'providerScopeKind',v_scope_kind,'providerScopeRef',v_scope_ref,
        'assertionKind','workspace_owner_attestation','settlementEligible',false,'replayed',true);
    end if;
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_IDEMPOTENCY_CONFLICT' using errcode='P0001';
  end if;
  if exists (select 1 from private.provider_billing_attributions a
      where a.workspace_id=p_workspace_id and a.credential_handle_id=v_credential_id
        and a.credential_epoch=v_epoch
        and not exists (select 1 from private.provider_billing_attribution_events e
          where e.workspace_id=a.workspace_id and e.attribution_id=a.attribution_id and e.event_type='revoked')) then
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_EXISTS' using errcode='P0001';
  end if;

  insert into private.provider_billing_attributions(workspace_id,attribution_id,credential_handle_id,
    credential_epoch,provider_key,billing_account_ref,provider_scope_kind,provider_scope_ref,created_by)
  values(p_workspace_id,v_attribution_id,v_credential_id,v_epoch,v_handle.provider_id,v_account,
    v_scope_kind,v_scope_ref,p_actor_id);
  insert into private.provider_billing_attribution_events(workspace_id,attribution_id,actor_id,event_type)
  values(p_workspace_id,v_attribution_id,p_actor_id,'owner_attested');
  return jsonb_build_object('schemaVersion',1,'attributionId',v_attribution_id,
    'credentialHandleId',v_credential_id,'credentialEpoch',v_epoch::text,
    'providerKey',v_handle.provider_id,'billingAccountRef',v_account,
    'providerScopeKind',v_scope_kind,'providerScopeRef',v_scope_ref,
    'assertionKind','workspace_owner_attestation','settlementEligible',false,'replayed',false);
end
$$;

create function private.revoke_provider_billing_attribution_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid, p_attribution_id uuid, p_confirmation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_attribution private.provider_billing_attributions%rowtype;
  v_role text;
  v_replayed boolean := false;
begin
  if p_actor_id is null or p_workspace_id is null or p_attribution_id is null
     or p_confirmation is distinct from 'REVOKE_PROVIDER_BILLING_ATTRIBUTION' then
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_INVALID' using errcode='P0001';
  end if;
  select m.role into v_role from public.memberships m join public.workspaces w on w.id=m.workspace_id
   where m.workspace_id=p_workspace_id and m.user_id=p_actor_id and m.state='active' and w.state='active';
  if v_role is distinct from 'owner' then
    raise exception 'PROVIDER_BILLING_ATTRIBUTION_FORBIDDEN' using errcode='P0001';
  end if;
  select * into v_attribution from private.provider_billing_attributions a
   where a.workspace_id=p_workspace_id and a.attribution_id=p_attribution_id for update;
  if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if exists (select 1 from private.provider_billing_attribution_events e
      where e.workspace_id=p_workspace_id and e.attribution_id=p_attribution_id and e.event_type='revoked') then
    v_replayed := true;
  else
    insert into private.provider_billing_attribution_events(workspace_id,attribution_id,actor_id,event_type)
    values(p_workspace_id,p_attribution_id,p_actor_id,'revoked');
  end if;
  return jsonb_build_object('schemaVersion',1,'attributionId',p_attribution_id,
    'state','revoked','settlementEligible',false,'replayed',v_replayed);
end
$$;

alter function private.get_provider_billing_attributions_for_owner_v1(uuid,uuid) owner to noitra_rpc_owner;
alter function private.attest_provider_billing_attribution_for_owner_v1(uuid,uuid,jsonb) owner to noitra_rpc_owner;
alter function private.revoke_provider_billing_attribution_for_owner_v1(uuid,uuid,uuid,text) owner to noitra_rpc_owner;
revoke all on function private.get_provider_billing_attributions_for_owner_v1(uuid,uuid),
  private.attest_provider_billing_attribution_for_owner_v1(uuid,uuid,jsonb),
  private.revoke_provider_billing_attribution_for_owner_v1(uuid,uuid,uuid,text)
  from public,anon,authenticated,noitra_worker,noitra_registry_operator;
grant execute on function private.get_provider_billing_attributions_for_owner_v1(uuid,uuid),
  private.attest_provider_billing_attribution_for_owner_v1(uuid,uuid,jsonb),
  private.revoke_provider_billing_attribution_for_owner_v1(uuid,uuid,uuid,text) to noitra_web,postgres;

reset role;
commit;
