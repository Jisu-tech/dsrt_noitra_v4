-- Let workspace credential owners request review of a provider-listed model
-- without treating that listing as route authorization or sending task content.
begin;

grant select on public.workspaces, public.memberships, public.credential_handles,
  public.registry_effective_route_bindings to noitra_rpc_owner;
grant references (workspace_id, user_id) on public.memberships to noitra_rpc_owner;
grant references (workspace_id, id) on public.credential_handles to noitra_rpc_owner;
grant select on private.byok_credential_models to noitra_rpc_owner;

set local role noitra_rpc_owner;

create table private.byok_route_approval_requests (
  workspace_id uuid not null,
  request_id uuid not null,
  requester_id uuid not null,
  credential_handle_id uuid not null,
  credential_epoch bigint not null check (credential_epoch > 0),
  provider_key text not null check (provider_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  model_id text not null check (length(model_id) between 1 and 256 and model_id !~ '[[:cntrl:][:space:]]'),
  requested_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, request_id),
  unique (workspace_id, credential_handle_id, credential_epoch, model_id),
  foreign key (workspace_id, requester_id) references public.memberships(workspace_id, user_id) on delete restrict,
  foreign key (workspace_id, credential_handle_id) references public.credential_handles(workspace_id, id) on delete restrict
);
create index byok_route_approval_requests_queue
  on private.byok_route_approval_requests (requested_at, request_id);
create trigger byok_route_approval_requests_append_only
  before update or delete on private.byok_route_approval_requests
  for each row execute function private.reject_append_only_change();
alter table private.byok_route_approval_requests enable row level security;
create policy byok_route_approval_requests_registry_read
  on private.byok_route_approval_requests for select to noitra_registry_operator using (true);
revoke all on private.byok_route_approval_requests from public, anon, authenticated,
  noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.byok_route_approval_requests to noitra_rpc_owner;

create function private.request_byok_model_route_review_v1(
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

  select h.epoch,h.provider_id
    into v_epoch,v_provider
    from public.credential_handles h
    join private.byok_credential_models model on model.workspace_id=h.workspace_id
      and model.credential_handle_id=h.id and model.model_id=p_model_id and model.lifecycle='active'
   where h.workspace_id=p_workspace_id and h.id=p_credential_handle_id
     and h.state='active' and h.provider_verified_at is not null
     and h.owner_id=p_actor;
  if not found then raise exception 'BYOK_MODEL_NOT_PROVIDER_VERIFIED' using errcode='P0001'; end if;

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

create function private.list_byok_model_route_review_requests_v1(
  p_actor uuid, p_workspace_id uuid, p_credential_handle_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_routes jsonb;
  v_requests jsonb;
begin
  if p_actor is null or p_workspace_id is null or p_credential_handle_id is null then
    raise exception 'NOT_FOUND' using errcode='P0001';
  end if;
  select m.role into v_role from public.memberships m join public.workspaces w
    on w.id=m.workspace_id and w.state='active'
   where m.workspace_id=p_workspace_id and m.user_id=p_actor and m.state='active';
  if v_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if not exists(select 1 from public.credential_handles h where h.workspace_id=p_workspace_id
       and h.id=p_credential_handle_id and h.owner_id=p_actor) then
    raise exception 'NOT_FOUND' using errcode='P0001';
  end if;
  v_routes := private.list_byok_execution_route_options(p_actor,p_workspace_id,p_credential_handle_id);
  select coalesce(jsonb_agg(jsonb_build_object(
      'requestId',r.request_id,'modelId',r.model_id,'providerKey',r.provider_key,
      'requestedAtUtc',r.requested_at,
      'status',case when exists(select 1 from jsonb_array_elements(coalesce(v_routes->'routes','[]'::jsonb)) route(value)
        where route.value->>'modelId'=r.model_id) then 'available' else 'review_pending' end
    ) order by r.requested_at desc,r.request_id), '[]'::jsonb)
    into v_requests
    from private.byok_route_approval_requests r
    join public.credential_handles h on h.workspace_id=r.workspace_id and h.id=r.credential_handle_id
   where r.workspace_id=p_workspace_id and r.credential_handle_id=p_credential_handle_id
     and r.credential_epoch=h.epoch;
  return jsonb_build_object('schemaVersion',1,'workspaceId',p_workspace_id,
    'credentialHandleId',p_credential_handle_id,'requests',v_requests);
end
$$;

alter function private.request_byok_model_route_review_v1(uuid,uuid,uuid,text) owner to noitra_rpc_owner;
alter function private.list_byok_model_route_review_requests_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.request_byok_model_route_review_v1(uuid,uuid,uuid,text)
  from public,anon,authenticated,noitra_worker,noitra_registry_operator;
revoke all on function private.list_byok_model_route_review_requests_v1(uuid,uuid,uuid)
  from public,anon,authenticated,noitra_worker,noitra_registry_operator;
grant execute on function private.request_byok_model_route_review_v1(uuid,uuid,uuid,text) to noitra_web;
grant execute on function private.list_byok_model_route_review_requests_v1(uuid,uuid,uuid) to noitra_web;
grant select on private.byok_route_approval_requests to noitra_registry_operator;

reset role;
commit;
