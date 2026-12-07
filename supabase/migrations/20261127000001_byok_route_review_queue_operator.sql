begin;

-- Give the registry operator and the internal PostgreSQL admin a bounded,
-- secret-free view of account-listed model requests. This is triage only: it
-- never publishes registry records, grants entitlement, enables routes, or
-- authorizes provider egress. The admin grant supports Supabase projects where
-- the postgres login cannot SET ROLE to the non-login operator role.
set local role noitra_rpc_owner;

create function private.list_byok_route_review_queue_v1(
  p_after_requested_at timestamptz,
  p_after_request_id uuid,
  p_limit integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request record;
  v_result jsonb := '[]'::jsonb;
  v_route_options jsonb;
  v_has_more boolean := false;
  v_seen integer := 0;
begin
  if p_limit is null or p_limit not between 1 and 100
     or ((p_after_requested_at is null) <> (p_after_request_id is null)) then
    raise exception 'INVALID_BYOK_ROUTE_REVIEW_QUEUE_REQUEST' using errcode = 'P0001';
  end if;

  for v_request in
    select r.workspace_id, r.request_id, r.requester_id, r.credential_handle_id,
      r.credential_epoch, r.provider_key, r.model_id, r.requested_at,
      h.epoch as current_credential_epoch, h.state as credential_state,
      h.provider_verified_at, h.owner_id,
      model.lifecycle as account_model_lifecycle
    from private.byok_route_approval_requests r
    join public.credential_handles h
      on h.workspace_id = r.workspace_id and h.id = r.credential_handle_id
    left join private.byok_credential_models model
      on model.workspace_id = r.workspace_id
      and model.credential_handle_id = r.credential_handle_id
      and model.model_id = r.model_id
    where p_after_requested_at is null
       or (r.requested_at, r.request_id) > (p_after_requested_at, p_after_request_id)
    order by r.requested_at, r.request_id
    limit p_limit + 1
  loop
    v_seen := v_seen + 1;
    if v_seen > p_limit then
      v_has_more := true;
      exit;
    end if;

    v_route_options := null;
    if v_request.credential_state = 'active'
       and v_request.provider_verified_at is not null
       and v_request.current_credential_epoch = v_request.credential_epoch
       and v_request.account_model_lifecycle = 'active' then
      begin
        v_route_options := private.list_byok_execution_route_options(
          v_request.owner_id, v_request.workspace_id, v_request.credential_handle_id
        );
      exception when sqlstate 'P0001' then
        -- Membership or credential authority may have changed since the request.
        -- Treat that expected revocation as stale; surface other failures.
        v_route_options := null;
      end;
    end if;

    v_result := v_result || jsonb_build_array(jsonb_build_object(
      'workspaceId', v_request.workspace_id,
      'requestId', v_request.request_id,
      'requesterId', v_request.requester_id,
      'credentialHandleId', v_request.credential_handle_id,
      'requestedCredentialEpoch', v_request.credential_epoch::text,
      'currentCredentialEpoch', v_request.current_credential_epoch::text,
      'providerKey', v_request.provider_key,
      'modelId', v_request.model_id,
      'requestedAtUtc', v_request.requested_at,
      'credentialState', v_request.credential_state,
      'providerVerified', v_request.provider_verified_at is not null,
      'accountModelLifecycle', v_request.account_model_lifecycle,
      'routeStatus', case
        when v_request.credential_state <> 'active'
          or v_request.current_credential_epoch <> v_request.credential_epoch
          or v_request.provider_verified_at is null then 'credential_stale'
        when v_request.account_model_lifecycle is distinct from 'active' then 'account_model_unavailable'
        when exists (
          select 1 from jsonb_array_elements(coalesce(v_route_options->'routes', '[]'::jsonb)) route(value)
          where route.value->>'modelId' = v_request.model_id
        ) then 'available'
        else 'registry_review_required'
      end,
      'triageOnly', true
    ));
  end loop;

  return jsonb_build_object(
    'schemaVersion', 1,
    'requests', v_result,
    'hasMore', v_has_more,
    'nextCursor', case when v_has_more then (
      select jsonb_build_object('requestedAtUtc', (item->>'requestedAtUtc')::timestamptz,
        'requestId', (item->>'requestId')::uuid)
      from jsonb_array_elements(v_result) item
      order by (item->>'requestedAtUtc')::timestamptz desc, item->>'requestId' desc
      limit 1
    ) else null end
  );
end
$$;

alter function private.list_byok_route_review_queue_v1(timestamptz, uuid, integer) owner to noitra_rpc_owner;
revoke all on function private.list_byok_route_review_queue_v1(timestamptz, uuid, integer)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.list_byok_route_review_queue_v1(timestamptz, uuid, integer)
  to noitra_registry_operator, postgres;
grant select on private.byok_credential_models to noitra_rpc_owner;

reset role;
commit;
