begin;

alter table public.credential_handles
  add column provider_verified_at timestamptz,
  add column provider_catalog_truncated boolean not null default false;

create table private.byok_credential_models (
  workspace_id uuid not null,
  credential_handle_id uuid not null,
  model_id text not null check (length(model_id) between 1 and 256 and model_id !~ '[[:cntrl:][:space:]]'),
  display_name text not null check (length(display_name) between 1 and 256 and display_name !~ '[[:cntrl:]]'),
  lifecycle text not null check (lifecycle in ('active','deprecated','retired','unknown')),
  observed_at timestamptz not null,
  primary key (workspace_id, credential_handle_id, model_id),
  foreign key (workspace_id, credential_handle_id)
    references public.credential_handles(workspace_id, id) on delete restrict
);
create index byok_credential_models_handle_idx
  on private.byok_credential_models(workspace_id, credential_handle_id, model_id);
alter table private.byok_credential_models enable row level security;
revoke all on private.byok_credential_models from public, anon, authenticated, noitra_web, noitra_worker;

grant select (provider_verified_at) on public.credential_handles to noitra_rpc_owner;
grant select (provider_catalog_truncated) on public.credential_handles to noitra_rpc_owner;
grant update (provider_verified_at, provider_catalog_truncated) on public.credential_handles to noitra_rpc_owner;
grant select, insert on private.byok_credential_models to noitra_rpc_owner;

set local role noitra_rpc_owner;

create function private.assert_byok_credential_write_access(p_actor_id uuid, p_workspace_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
begin
  if p_actor_id is null or p_workspace_id is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  select m.role into v_role
    from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id and m.state = 'active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role = 'viewer' then raise exception 'MODE_FORBIDDEN' using errcode = 'P0001'; end if;
  return true;
end
$$;

create or replace function private.list_byok_credential_options(p_actor_id uuid, p_workspace_id uuid)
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
    'canManageCredentials', v_role <> 'viewer',
    'providers', coalesce((
      select jsonb_agg(jsonb_build_object('providerKey', p.provider_key, 'displayName', p.display_name)
        order by p.provider_key)
        from public.registry_providers p
    ), '[]'::jsonb),
    'credentials', coalesce((
      select jsonb_agg(jsonb_build_object(
        'credentialHandleId', h.id, 'providerKey', h.provider_id,
        'epoch', h.epoch::text, 'state', h.state,
        'allowedDataClasses', to_jsonb(h.allowed_data_classes), 'createdAtUtc', h.created_at,
        'providerVerifiedAtUtc', h.provider_verified_at,
        'providerCatalogTruncated', h.provider_catalog_truncated
      ) order by h.created_at desc, h.id)
        from public.credential_handles h
       where h.workspace_id = p_workspace_id
         and (h.owner_id = p_actor_id or v_role in ('owner','admin'))
    ), '[]'::jsonb)
  ) into v_result;
  return v_result;
end
$$;

create function private.list_byok_credential_models(
  p_actor_id uuid, p_workspace_id uuid, p_credential_handle_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_handle record;
  v_models jsonb;
begin
  if p_actor_id is null or p_workspace_id is null or p_credential_handle_id is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  select m.role into v_role
    from public.memberships m join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id and m.state = 'active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select h.id, h.provider_id, h.provider_verified_at, h.provider_catalog_truncated, h.state
    into v_handle
    from public.credential_handles h
   where h.workspace_id = p_workspace_id and h.id = p_credential_handle_id
     and (h.owner_id = p_actor_id or v_role in ('owner','admin'));
  if not found or v_handle.state <> 'active' or v_handle.provider_verified_at is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'modelId', model.model_id, 'displayName', model.display_name,
    'lifecycle', model.lifecycle, 'observedAtUtc', model.observed_at
  ) order by model.model_id), '[]'::jsonb)
    into v_models
    from private.byok_credential_models model
   where model.workspace_id = p_workspace_id and model.credential_handle_id = p_credential_handle_id;
  return jsonb_build_object(
    'schemaVersion', 1, 'credentialHandleId', v_handle.id, 'providerKey', v_handle.provider_id,
    'providerVerifiedAtUtc', v_handle.provider_verified_at,
    'providerCatalogTruncated', v_handle.provider_catalog_truncated, 'models', v_models
  );
end
$$;

create function private.create_verified_byok_vault_credential(
  p_actor_id uuid, p_workspace_id uuid, p_provider_key text, p_api_key text,
  p_allowed_data_classes jsonb, p_provider_models jsonb, p_catalog_truncated boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_credential jsonb;
  v_handle_id uuid;
  v_verified_at timestamptz := clock_timestamp();
begin
  if p_provider_models is null or jsonb_typeof(p_provider_models) is distinct from 'array' then
    raise exception 'INVALID_PROVIDER_MODEL_CATALOG' using errcode = 'P0001';
  end if;
  if p_catalog_truncated is null
     or jsonb_array_length(p_provider_models) not between 1 and 2000
     or octet_length(p_provider_models::text) > 1048576
     or exists (
       select 1 from jsonb_array_elements(p_provider_models) as entry(value)
        where jsonb_typeof(entry.value) <> 'object'
           or not (entry.value ?& array['modelId','displayName','lifecycle'])
           or entry.value - array['modelId','displayName','lifecycle']::text[] <> '{}'::jsonb
           or jsonb_typeof(entry.value -> 'modelId') is distinct from 'string'
           or jsonb_typeof(entry.value -> 'displayName') is distinct from 'string'
           or jsonb_typeof(entry.value -> 'lifecycle') is distinct from 'string'
           or length(entry.value ->> 'modelId') not between 1 and 256
           or (entry.value ->> 'modelId') ~ '[[:cntrl:][:space:]]'
           or length(entry.value ->> 'displayName') not between 1 and 256
           or (entry.value ->> 'displayName') ~ '[[:cntrl:]]'
           or entry.value ->> 'lifecycle' not in ('active','deprecated','retired','unknown')
     )
     or (select count(*) <> count(distinct entry.value ->> 'modelId')
           from jsonb_array_elements(p_provider_models) as entry(value)) then
    raise exception 'INVALID_PROVIDER_MODEL_CATALOG' using errcode = 'P0001';
  end if;

  v_credential := private.create_byok_vault_credential(
    p_actor_id, p_workspace_id, p_provider_key, p_api_key, p_allowed_data_classes
  );
  v_handle_id := (v_credential ->> 'credentialHandleId')::uuid;
  update public.credential_handles h
     set provider_verified_at = v_verified_at,
         provider_catalog_truncated = p_catalog_truncated
   where h.workspace_id = p_workspace_id and h.id = v_handle_id
     and h.owner_id = p_actor_id and h.provider_id = p_provider_key and h.state = 'active';
  if not found then raise exception 'CREDENTIAL_VERIFICATION_BINDING_INVALID' using errcode = 'P0001'; end if;

  insert into private.byok_credential_models(
    workspace_id, credential_handle_id, model_id, display_name, lifecycle, observed_at
  )
  select p_workspace_id, v_handle_id,
    entry.value ->> 'modelId', entry.value ->> 'displayName',
    entry.value ->> 'lifecycle', v_verified_at
    from jsonb_array_elements(p_provider_models) as entry(value);

  return v_credential || jsonb_build_object(
    'providerVerifiedAtUtc', v_verified_at,
    'providerCatalogTruncated', p_catalog_truncated,
    'models', (
      select jsonb_agg(jsonb_build_object(
        'modelId', model.model_id, 'displayName', model.display_name,
        'lifecycle', model.lifecycle, 'observedAtUtc', model.observed_at
      ) order by model.model_id)
        from private.byok_credential_models model
       where model.workspace_id = p_workspace_id and model.credential_handle_id = v_handle_id
    )
  );
end
$$;

alter function private.assert_byok_credential_write_access(uuid,uuid) owner to noitra_rpc_owner;
alter function private.list_byok_credential_options(uuid,uuid) owner to noitra_rpc_owner;
alter function private.list_byok_credential_models(uuid,uuid,uuid) owner to noitra_rpc_owner;
alter function private.create_verified_byok_vault_credential(uuid,uuid,text,text,jsonb,jsonb,boolean) owner to noitra_rpc_owner;
revoke all on function private.assert_byok_credential_write_access(uuid,uuid),
  private.list_byok_credential_options(uuid,uuid),
  private.list_byok_credential_models(uuid,uuid,uuid),
  private.create_verified_byok_vault_credential(uuid,uuid,text,text,jsonb,jsonb,boolean)
  from public, anon, authenticated, noitra_worker;
revoke all on function private.create_byok_vault_credential(uuid,uuid,text,text,jsonb) from noitra_web;
grant execute on function private.assert_byok_credential_write_access(uuid,uuid),
  private.list_byok_credential_options(uuid,uuid),
  private.list_byok_credential_models(uuid,uuid,uuid),
  private.create_verified_byok_vault_credential(uuid,uuid,text,text,jsonb,jsonb,boolean) to noitra_web;

reset role;
commit;
