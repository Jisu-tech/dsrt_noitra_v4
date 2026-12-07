-- A provider may authenticate a key while returning no account-visible models.
-- Keep credential verification independent from model availability.
begin;

set local role noitra_rpc_owner;

create or replace function private.create_verified_byok_vault_credential(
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
     or jsonb_array_length(p_provider_models) not between 0 and 2000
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
    'models', coalesce((
      select jsonb_agg(jsonb_build_object(
        'modelId', model.model_id, 'displayName', model.display_name,
        'lifecycle', model.lifecycle, 'observedAtUtc', model.observed_at
      ) order by model.model_id)
        from private.byok_credential_models model
       where model.workspace_id = p_workspace_id and model.credential_handle_id = v_handle_id
    ), '[]'::jsonb)
  );
end
$$;

commit;
