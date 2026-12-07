-- Expose only the consent classes bound to the currently active BYOK handle.
-- The routing source reader supplies the handle and epoch from its verified
-- quote-pinned binding; this function rechecks those values against live state.
create function private.read_byok_credential_data_permissions(
  p_workspace_id uuid, p_credential_handle_id uuid, p_credential_epoch bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_permission jsonb;
begin
  if p_workspace_id is null or p_credential_handle_id is null or p_credential_epoch is null
     or p_credential_epoch < 1 then
    raise exception 'BYOK_CREDENTIAL_PERMISSION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'schemaVersion', 1,
    'credentialHandleId', h.id,
    'credentialEpoch', h.epoch::text,
    'allowedDataClasses', to_jsonb(h.allowed_data_classes))
    into v_permission
    from public.credential_handles h
   where h.workspace_id = p_workspace_id
     and h.id = p_credential_handle_id
     and h.epoch = p_credential_epoch
     and h.state = 'active'
     and private.is_canonical_data_class_set_v1(to_jsonb(h.allowed_data_classes))
     and h.allowed_data_classes <@ array[
       'credential_material','financial_data','health_data','personal_data','security_sensitive','workspace_private'
     ]::text[]
     and 'workspace_private' = any(h.allowed_data_classes);

  if v_permission is null then
    raise exception 'BYOK_CREDENTIAL_PERMISSION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_permission;
end
$$;

alter function private.read_byok_credential_data_permissions(uuid,uuid,bigint) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.read_byok_credential_data_permissions(uuid,uuid,bigint)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant execute on function private.read_byok_credential_data_permissions(uuid,uuid,bigint)
  to noitra_rpc_owner;
reset role;
