begin;

-- Model discovery is not route authority. Expose a provider-listed model to
-- the chat picker only when an exact BYOK route binding is still current and
-- its endpoint surface is implemented by the guarded worker adapter.
set local role noitra_rpc_owner;

create or replace function private.list_byok_execution_route_options(
  p_actor_id uuid,
  p_workspace_id uuid,
  p_credential_handle_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text;
  v_candidate record;
  v_authority jsonb;
  v_options jsonb := '[]'::jsonb;
  v_seen integer := 0;
  v_truncated boolean := false;
begin
  if p_actor_id is null or p_workspace_id is null or p_credential_handle_id is null then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  select m.role into v_role
    from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = p_actor_id and m.state = 'active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;

  if not exists (
    select 1 from public.credential_handles h
     where h.workspace_id = p_workspace_id and h.id = p_credential_handle_id
       and h.owner_id = p_actor_id and h.state = 'active' and h.provider_verified_at is not null
  ) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  for v_candidate in
    select b.binding_id, b.operation, b.credential_epoch,
      d.id as deployment_revision_id, d.registry_provider_id,
      identity.id as model_identity_id, identity.provider_model_id as model_id,
      model.display_name, model.lifecycle, model.observed_at,
      h.provider_id as provider_key, endpoint.surface_id
    from public.registry_effective_route_bindings b
    join public.credential_handles h on h.workspace_id = b.workspace_id
      and h.id = b.credential_handle_id and h.owner_id = b.owner_id
      and h.epoch = b.credential_epoch and h.state = 'active'
    join private.byok_credential_models model on model.workspace_id = b.workspace_id
      and model.credential_handle_id = h.id
    join public.deployment_revisions d on d.id = b.deployment_revision_id
    join public.registry_providers provider on provider.id = d.registry_provider_id
      and provider.provider_key = h.provider_id
    join public.provider_model_identities identity on identity.provider_id = d.registry_provider_id
      and identity.id = d.model_identity_id and identity.provider_model_id = d.model_id
      and identity.provider_model_id = model.model_id
    join public.registry_endpoint_configs endpoint on endpoint.provider_id = d.registry_provider_id
      and endpoint.config_key = b.endpoint_config_id and endpoint.surface_id = d.surface_id
      and endpoint.approval_state = 'approved'
    join lateral (select coalesce(endpoint.endpoint_path, case endpoint.surface_id
      when 'openai_chat_completions_sse_v1' then '/v1/chat/completions'
      when 'anthropic_messages_sse_v1' then '/v1/messages' end) as request_path) api_path on true
    where b.workspace_id = p_workspace_id and b.owner_id = p_actor_id
      and b.credential_handle_id = p_credential_handle_id and b.credential_epoch = h.epoch
      and b.operation = 'model.generate' and model.lifecycle = 'active'
      and endpoint.surface_id in ('openai_chat_completions_sse_v1', 'anthropic_messages_sse_v1')
      and ((endpoint.surface_id = 'openai_chat_completions_sse_v1'
          and right(api_path.request_path, length('/chat/completions')) = '/chat/completions')
        or (endpoint.surface_id = 'anthropic_messages_sse_v1'
          and right(api_path.request_path, length('/v1/messages')) = '/v1/messages'))
      and exists (
        select 1 from unnest(endpoint.allowed_path_prefixes) as prefix(value)
         where api_path.request_path = prefix.value
            or (right(prefix.value, 1) = '/' and left(api_path.request_path, length(prefix.value)) = prefix.value)
            or (right(prefix.value, 1) <> '/' and left(api_path.request_path, length(prefix.value) + 1) = prefix.value || '/')
      )
    order by model.model_id, b.binding_id
    limit 257
  loop
    v_seen := v_seen + 1;
    if v_seen > 256 then
      v_truncated := true;
      exit;
    end if;
    -- The shared authority reader checks the complete current deployment,
    -- endpoint, capability, health, control, tariff, policy, and entitlement
    -- chain. A stale binding is omitted; infrastructure errors still surface.
    begin
      v_authority := private.read_byok_route_authority_source(
        p_actor_id, p_workspace_id, v_candidate.binding_id, v_candidate.operation);
    exception when sqlstate 'P0001' then
      v_authority := null;
    end;

    if v_authority is not null
       and v_authority->>'requestedModelId' = v_candidate.model_id
       and v_authority->>'modelIdentityId' = v_candidate.model_identity_id::text
       and v_authority->'credentialHandle'->>'id' = p_credential_handle_id::text
       and v_authority->'credentialHandle'->>'epoch' = v_candidate.credential_epoch::text
       and v_authority->'routeBinding'->>'deploymentRevisionId' = v_candidate.deployment_revision_id::text then
      v_options := v_options || jsonb_build_array(jsonb_build_object(
        'bindingId', v_candidate.binding_id,
        'credentialHandleId', p_credential_handle_id,
        'credentialEpoch', v_candidate.credential_epoch::text,
        'providerKey', v_candidate.provider_key,
        'modelId', v_candidate.model_id,
        'displayName', v_candidate.display_name,
        'modelIdentityId', v_candidate.model_identity_id,
        'deploymentRevisionId', v_candidate.deployment_revision_id,
        'operation', v_candidate.operation,
        'surfaceId', v_candidate.surface_id,
        'catalogObservedAtUtc', v_candidate.observed_at,
        'authorityCapturedAtUtc', v_authority->>'capturedAtUtc'
      ));
    end if;
  end loop;

  return jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', p_workspace_id,
    'credentialHandleId', p_credential_handle_id,
    'truncated', v_truncated,
    'routes', v_options
  );
end
$$;

alter function private.list_byok_execution_route_options(uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.list_byok_execution_route_options(uuid,uuid,uuid)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.list_byok_execution_route_options(uuid,uuid,uuid) to noitra_web;
grant select on public.provider_model_identities, public.registry_endpoint_configs,
  public.registry_providers, public.registry_effective_route_bindings,
  public.deployment_revisions to noitra_rpc_owner;
grant select on private.byok_credential_models to noitra_rpc_owner;

reset role;
commit;
