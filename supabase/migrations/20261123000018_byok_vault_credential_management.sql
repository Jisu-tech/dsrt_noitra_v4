-- User managed credentials are written only to Supabase Vault. Application
-- tables retain opaque Vault IDs and lifecycle metadata, never credential bytes.
do $$
begin
  if to_regclass('vault.secrets') is null
     or to_regprocedure('vault.create_secret(text,text,text,uuid)') is null then
    raise exception 'BYOK_VAULT_NOT_READY' using errcode = '55000';
  end if;
end
$$;

-- PostgreSQL evaluates CHECK expressions as the role applying the row change.
-- The application can write credential handles only through RPCs owned by
-- noitra_rpc_owner; postgres also needs this pure predicate for the constraint.
set local role noitra_rpc_owner;
grant execute on function private.is_canonical_data_class_set_v1(jsonb) to postgres;
reset role;

alter table public.credential_handles
  add column allowed_data_classes text[] not null default array['workspace_private']::text[]
  check (cardinality(allowed_data_classes) between 1 and 6
    and private.is_canonical_data_class_set_v1(to_jsonb(allowed_data_classes))
    and allowed_data_classes <@ array[
      'credential_material','financial_data','health_data','personal_data','security_sensitive','workspace_private'
    ]::text[]);

create table private.byok_credential_events (
  workspace_id uuid not null,
  credential_handle_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  actor_id uuid not null,
  provider_key text not null check (provider_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  credential_epoch bigint not null check (credential_epoch > 0),
  event_type text not null check (event_type in ('created','revoked')),
  occurred_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  unique (workspace_id, credential_handle_id, credential_epoch, event_type),
  foreign key (workspace_id, credential_handle_id)
    references public.credential_handles(workspace_id, id) on delete restrict
);
create trigger byok_credential_events_append_only
  before update or delete on private.byok_credential_events
  for each row execute function private.reject_append_only_change();
alter table private.byok_credential_events enable row level security;
revoke all on private.byok_credential_events from public, anon, authenticated, noitra_web, noitra_worker;

grant usage on schema vault to noitra_rpc_owner;
grant execute on function vault.create_secret(text,text,text,uuid) to noitra_rpc_owner;
grant select (name), delete on vault.secrets to noitra_rpc_owner;
grant select on public.workspaces, public.memberships, public.registry_providers to noitra_rpc_owner;
grant select (workspace_id, id, owner_id, provider_id, epoch, state, allowed_data_classes, created_at),
  insert (workspace_id, id, owner_id, provider_id, secret_ref, epoch, state, allowed_data_classes),
  update (epoch, state) on public.credential_handles to noitra_rpc_owner;
grant select, insert on private.byok_credential_events to noitra_rpc_owner;

set local role noitra_rpc_owner;

create function private.list_byok_credential_options(p_actor_id uuid, p_workspace_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_result jsonb;
begin
  if p_actor_id is null or p_workspace_id is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  select m.role into v_role
    from public.memberships m join public.workspaces w on w.id = m.workspace_id
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id
     and m.state = 'active' and w.state = 'active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;

  select jsonb_build_object(
    'schemaVersion', 1,
    'providers', coalesce((
      select jsonb_agg(jsonb_build_object('providerKey', p.provider_key, 'displayName', p.display_name)
        order by p.provider_key)
        from public.registry_providers p
    ), '[]'::jsonb),
    'credentials', coalesce((
      select jsonb_agg(jsonb_build_object(
        'credentialHandleId', h.id, 'providerKey', h.provider_id,
        'epoch', h.epoch::text, 'state', h.state,
        'allowedDataClasses', to_jsonb(h.allowed_data_classes), 'createdAtUtc', h.created_at
      ) order by h.created_at desc, h.id)
        from public.credential_handles h
       where h.workspace_id = p_workspace_id
         and (h.owner_id = p_actor_id or v_role in ('owner','admin'))
    ), '[]'::jsonb)
  ) into v_result;
  return v_result;
end
$$;

create function private.create_byok_vault_credential(
  p_actor_id uuid, p_workspace_id uuid, p_provider_key text, p_api_key text, p_allowed_data_classes jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_handle_id uuid := gen_random_uuid();
  v_secret_id uuid;
  v_created_at timestamptz;
begin
  if p_actor_id is null or p_workspace_id is null
     or p_provider_key is null or p_provider_key !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
     or p_api_key is null or length(p_api_key) not between 16 and 16384
     or octet_length(p_api_key) > 16384
     or p_api_key ~ '[[:space:][:cntrl:]]'
     or not private.is_canonical_data_class_set_v1(p_allowed_data_classes)
     or not (p_allowed_data_classes <@ '["credential_material","financial_data","health_data","personal_data","security_sensitive","workspace_private"]'::jsonb)
     or not (p_allowed_data_classes ? 'workspace_private') then
    raise exception 'INVALID_CREDENTIAL' using errcode = 'P0001';
  end if;
  perform 1 from public.workspaces w
   where w.id = p_workspace_id and w.state = 'active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id and m.state = 'active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role = 'viewer' then raise exception 'MODE_FORBIDDEN' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.registry_providers p where p.provider_key = p_provider_key) then
    raise exception 'PROVIDER_NOT_FOUND' using errcode = 'P0001';
  end if;

  -- The key is a bound function argument and is passed directly to Vault. It is
  -- never concatenated into SQL, returned, or copied to application metadata.
  v_secret_id := vault.create_secret(p_api_key,
    'noitra_byok_' || replace(v_handle_id::text, '-', ''),
    'Noitra BYOK credential ' || v_handle_id::text);
  if v_secret_id is null then raise exception 'VAULT_WRITE_FAILED' using errcode = 'P0001'; end if;
  insert into public.credential_handles(
    workspace_id, id, owner_id, provider_id, secret_ref, epoch, state, allowed_data_classes
  ) values (
    p_workspace_id, v_handle_id, p_actor_id, p_provider_key, v_secret_id::text, 1, 'active',
    array(select c.value from jsonb_array_elements_text(p_allowed_data_classes) as c(value) order by c.value)
  ) returning created_at into v_created_at;
  insert into private.byok_credential_events(
    workspace_id, credential_handle_id, actor_id, provider_key, credential_epoch, event_type
  ) values (p_workspace_id, v_handle_id, p_actor_id, p_provider_key, 1, 'created');

  return jsonb_build_object('schemaVersion', 1, 'credentialHandleId', v_handle_id,
    'providerKey', p_provider_key, 'epoch', '1', 'state', 'active',
    'allowedDataClasses', to_jsonb(array(select c.value from jsonb_array_elements_text(p_allowed_data_classes) as c(value) order by c.value)),
    'createdAtUtc', v_created_at);
end
$$;

create function private.revoke_byok_vault_credential(
  p_actor_id uuid, p_workspace_id uuid, p_credential_handle_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_handle record;
  v_epoch bigint;
begin
  if p_actor_id is null or p_workspace_id is null or p_credential_handle_id is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  select m.role into v_role from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id and m.state = 'active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select h.id, h.provider_id, h.epoch, h.state, h.allowed_data_classes into v_handle
    from public.credential_handles h
   where h.workspace_id = p_workspace_id and h.id = p_credential_handle_id
     and (h.owner_id = p_actor_id or v_role in ('owner','admin'))
   for update;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_handle.state = 'revoked' then
    return jsonb_build_object('schemaVersion',1,'credentialHandleId',v_handle.id,
      'providerKey',v_handle.provider_id,'epoch',v_handle.epoch::text,'state','revoked',
      'allowedDataClasses',to_jsonb(v_handle.allowed_data_classes));
  end if;
  if v_handle.epoch >= 9223372036854775807 then
    raise exception 'CREDENTIAL_EPOCH_EXHAUSTED' using errcode = 'P0001';
  end if;
  update public.credential_handles h set state = 'revoked', epoch = h.epoch + 1
   where h.workspace_id = p_workspace_id and h.id = p_credential_handle_id
   returning h.epoch into v_epoch;
  -- Use the deterministic secret name so this metadata RPC owner never needs
  -- SELECT on secret_ref. The credential bytes stay inside Vault.
  delete from vault.secrets where name = 'noitra_byok_' || replace(v_handle.id::text, '-', '');
  -- Revocation is authoritative even if Vault already removed the secret
  -- out-of-band. Rolling back the epoch bump in that case would leave stale
  -- active authorization metadata that the owner cannot revoke through this RPC.
  insert into private.byok_credential_events(
    workspace_id, credential_handle_id, actor_id, provider_key, credential_epoch, event_type
  ) values (p_workspace_id, v_handle.id, p_actor_id, v_handle.provider_id, v_epoch, 'revoked');
  return jsonb_build_object('schemaVersion',1,'credentialHandleId',v_handle.id,
    'providerKey',v_handle.provider_id,'epoch',v_epoch::text,'state','revoked',
    'allowedDataClasses',to_jsonb(v_handle.allowed_data_classes));
end
$$;

alter function private.list_byok_credential_options(uuid,uuid) owner to noitra_rpc_owner;
alter function private.create_byok_vault_credential(uuid,uuid,text,text,jsonb) owner to noitra_rpc_owner;
alter function private.revoke_byok_vault_credential(uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.list_byok_credential_options(uuid,uuid),
  private.create_byok_vault_credential(uuid,uuid,text,text,jsonb),
  private.revoke_byok_vault_credential(uuid,uuid,uuid)
  from public, anon, authenticated, noitra_worker;
grant execute on function private.list_byok_credential_options(uuid,uuid),
  private.create_byok_vault_credential(uuid,uuid,text,text,jsonb),
  private.revoke_byok_vault_credential(uuid,uuid,uuid) to noitra_web;

reset role;
