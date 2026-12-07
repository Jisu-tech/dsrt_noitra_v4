-- OpenRouter's authenticated model catalog reports current model identities but
-- does not provide lifecycle labels. Keep those entries reviewable when they
-- are present in the fresh, provider-verified snapshot for the active key.
-- This only records a content-free route-review request; it does not approve a
-- route, grant a credential entitlement, or authorize provider egress.
begin;
set local role noitra_rpc_owner;

create or replace function private.request_byok_model_route_review_v1(
  p_actor uuid, p_workspace_id uuid, p_credential_handle_id uuid, p_model_id text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_request private.byok_route_approval_requests%rowtype;
  v_role text;
  v_epoch bigint;
  v_provider text;
  v_routes jsonb;
begin
  if p_actor is null or p_workspace_id is null or p_credential_handle_id is null
     or p_model_id is null or length(p_model_id) not between 1 and 256
     or p_model_id ~ '[[:cntrl:][:space:]]' then
    raise exception 'INVALID_BYOK_ROUTE_REVIEW_REQUEST' using errcode = 'P0001';
  end if;
  select m.role into v_role
    from public.memberships m join public.workspaces w on w.id=m.workspace_id and w.state='active'
   where m.workspace_id=p_workspace_id and m.user_id=p_actor and m.state='active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_role='viewer' then raise exception 'MODE_FORBIDDEN' using errcode='P0001'; end if;

  -- OpenRouter's /models response establishes current account visibility, but
  -- its parser correctly marks lifecycle as unknown. Accept that label only
  -- while the credential and exact account-model observation are fresh.
  select h.epoch,h.provider_id
    into v_epoch,v_provider
    from public.credential_handles h
    join private.byok_credential_models model on model.workspace_id=h.workspace_id
      and model.credential_handle_id=h.id and model.model_id=p_model_id
      and model.lifecycle in ('active','unknown')
      and model.observed_at >= clock_timestamp()-interval '7 days'
   where h.workspace_id=p_workspace_id and h.id=p_credential_handle_id
     and h.state='active' and h.provider_verified_at is not null
     and h.provider_verified_at >= clock_timestamp()-interval '7 days'
     and h.owner_id=p_actor;
  if not found then
    raise exception 'BYOK_MODEL_NOT_IN_CURRENT_VERIFIED_CATALOG' using errcode='P0001';
  end if;

  select * into v_request from private.byok_route_approval_requests r
   where r.workspace_id=p_workspace_id and r.credential_handle_id=p_credential_handle_id
     and r.credential_epoch=v_epoch and r.model_id=p_model_id;
  if not found then
    if (select count(*) from private.byok_route_approval_requests r
         where r.workspace_id=p_workspace_id and r.requester_id=p_actor
           and r.requested_at > clock_timestamp()-interval '24 hours') >= 20 then
      raise exception 'RATE_LIMITED' using errcode='P0001';
    end if;
    insert into private.byok_route_approval_requests(
      workspace_id,request_id,requester_id,credential_handle_id,credential_epoch,provider_key,model_id,requested_at
    ) values (p_workspace_id,extensions.gen_random_uuid(),p_actor,p_credential_handle_id,v_epoch,v_provider,p_model_id,clock_timestamp())
    on conflict (workspace_id,credential_handle_id,credential_epoch,model_id) do nothing;
    select * into v_request from private.byok_route_approval_requests r
     where r.workspace_id=p_workspace_id and r.credential_handle_id=p_credential_handle_id
       and r.credential_epoch=v_epoch and r.model_id=p_model_id;
  end if;

  v_routes := private.list_byok_execution_route_options(p_actor,p_workspace_id,p_credential_handle_id);
  return jsonb_build_object(
    'schemaVersion',1,'workspaceId',p_workspace_id,'credentialHandleId',p_credential_handle_id,
    'requestId',v_request.request_id,'modelId',v_request.model_id,'requestedAtUtc',v_request.requested_at,
    'status',case when exists(select 1 from jsonb_array_elements(coalesce(v_routes->'routes','[]'::jsonb)) route(value)
      where route.value->>'modelId'=p_model_id) then 'available' else 'review_pending' end
  );
end
$$;

alter function private.request_byok_model_route_review_v1(uuid,uuid,uuid,text) owner to noitra_rpc_owner;
revoke all on function private.request_byok_model_route_review_v1(uuid,uuid,uuid,text)
  from public,anon,authenticated,noitra_worker,noitra_registry_operator;
grant execute on function private.request_byok_model_route_review_v1(uuid,uuid,uuid,text) to noitra_web;

commit;
