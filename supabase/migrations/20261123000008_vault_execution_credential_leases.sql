-- Resolve one provider credential only after its exact send permit is consumed.
-- The worker receives plaintext once; persistent lease rows contain metadata only.

do $$
begin
  if to_regclass('vault.decrypted_secrets') is null then
    raise exception 'EXECUTION_VAULT_NOT_READY' using errcode = '55000';
  end if;
end
$$;

create table private.managed_pool_credential_secret_refs (
  grant_key uuid not null,
  epoch bigint not null check (epoch > 0),
  deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
  provider_id uuid not null,
  vault_secret_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (grant_key, epoch),
  foreign key (grant_key, epoch)
    references public.registry_managed_pool_grants(grant_key, epoch) on delete restrict
);
create trigger managed_pool_credential_secret_refs_append_only
  before update or delete on private.managed_pool_credential_secret_refs
  for each row execute function private.reject_append_only_change();

create table private.execution_credential_leases (
  workspace_id uuid not null,
  lease_id uuid not null default gen_random_uuid(),
  permit_id uuid not null,
  attempt_id uuid not null,
  worker_id uuid not null,
  execution_job_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  authorization_ref uuid not null,
  credential_source_kind text not null check (credential_source_kind in ('byok_entitlement','managed_pool_grant')),
  provider_id uuid not null,
  operation text not null check (operation ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  credential_epoch bigint not null check (credential_epoch > 0),
  route_binding_digest text not null check (route_binding_digest ~ '^[0-9a-f]{64}$'),
  acquired_at timestamptz not null,
  expires_at timestamptz not null check (expires_at > acquired_at),
  state text not null default 'leased' check (state in ('leased','released','expired')),
  released_at timestamptz,
  primary key (workspace_id, lease_id),
  unique (lease_id),
  unique (workspace_id, permit_id),
  unique (workspace_id, attempt_id),
  check ((state = 'leased' and released_at is null)
    or (state = 'released' and released_at is not null)
    or (state = 'expired' and released_at is null))
);
create index execution_credential_leases_reaper
  on private.execution_credential_leases(expires_at, workspace_id, lease_id) where state = 'leased';

alter table private.managed_pool_credential_secret_refs enable row level security;
alter table private.execution_credential_leases enable row level security;
revoke all on private.managed_pool_credential_secret_refs, private.execution_credential_leases
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on private.managed_pool_credential_secret_refs to noitra_rpc_owner;
grant select, insert, update on private.execution_credential_leases to noitra_rpc_owner;
grant select on vault.decrypted_secrets to noitra_rpc_owner;
grant usage on schema vault to noitra_rpc_owner;
grant select on public.deployment_revisions, public.registry_managed_pool_grants to noitra_rpc_owner;
grant select on public.registry_managed_pool_grant_events, public.credential_handles,
  public.registry_effective_route_bindings to noitra_rpc_owner;
grant select (secret_ref) on public.credential_handles to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.execution_attempts,
  private.execution_send_permits to noitra_rpc_owner;
grant references on private.execution_send_permits, public.deployment_revisions,
  public.registry_managed_pool_grants to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.bind_managed_pool_vault_secret(
  p_grant_key uuid,
  p_epoch bigint,
  p_vault_secret_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_grant public.registry_managed_pool_grants%rowtype;
  v_provider_id text;
begin
  if p_grant_key is null or p_epoch is null or p_epoch < 1 or p_vault_secret_id is null then
    raise exception 'INVALID_MANAGED_POOL_VAULT_BINDING' using errcode = 'P0001';
  end if;
  select g.* into v_grant from public.registry_managed_pool_grants g
   where g.grant_key = p_grant_key and g.epoch = p_epoch and g.state = 'active'
   for share;
  if not found or v_grant.valid_from > clock_timestamp() or v_grant.valid_until <= clock_timestamp()
     or exists (select 1 from public.registry_managed_pool_grant_events e
       where e.grant_key = p_grant_key and e.epoch = p_epoch and e.action <> 'issued') then
    raise exception 'MANAGED_POOL_GRANT_NOT_CURRENT' using errcode = 'P0001';
  end if;
  select d.registry_provider_id::text into v_provider_id from public.deployment_revisions d
   where d.id = v_grant.deployment_revision_id and d.lifecycle_state in ('active','verified')
   for share;
  if not found or v_provider_id !~ '^[0-9a-fA-F-]{36}$'
     or not exists (select 1 from vault.decrypted_secrets s where s.id = p_vault_secret_id
       and length(s.decrypted_secret) between 1 and 16384
       and s.decrypted_secret !~ '[[:space:][:cntrl:]]') then
    raise exception 'MANAGED_POOL_VAULT_SECRET_UNAVAILABLE' using errcode = 'P0001';
  end if;
  insert into private.managed_pool_credential_secret_refs(
    grant_key, epoch, deployment_revision_id, provider_id, vault_secret_id
  ) values (p_grant_key, p_epoch, v_grant.deployment_revision_id, v_provider_id::uuid, p_vault_secret_id);
  return jsonb_build_object('schemaVersion',1,'grantKey',p_grant_key,'epoch',p_epoch::text,'bound',true);
end
$$;

create function private.resolve_execution_vault_credential(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_permit_id uuid,
  p_attempt_id uuid,
  p_request_proof_digest text,
  p_authorization_ref uuid,
  p_consumed_at timestamptz
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_permit private.execution_send_permits%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_authority jsonb;
  v_secret_ref text;
  v_secret_id uuid;
  v_secret text;
  v_lease_id uuid := gen_random_uuid();
  v_now timestamptz := clock_timestamp();
  v_expires_at timestamptz;
  v_source_kind text;
  v_provider_id uuid;
  v_operation text;
  v_epoch bigint;
  v_metadata jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_permit_id is null
     or p_attempt_id is null or p_authorization_ref is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$'
     or p_consumed_at is null then
    raise exception 'EXECUTION_CREDENTIAL_REQUEST_INVALID' using errcode = 'P0001';
  end if;

  -- Lock order matches permit consumption: node job, attempt, permit.
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.execution_kind <> 'model' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= v_now then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.route_binding_id = v_job.route_binding_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     and a.worker_id = p_worker
     and a.lease_fence = p_lease_fence and a.request_proof_digest = p_request_proof_digest
   for update;
  if not found or v_attempt.dispatch_state <> 'send_permitted'
     or v_attempt.content_state <> 'none' or v_attempt.settlement_state <> 'reserved'
     or v_attempt.deadline_at <= v_now or v_attempt.finished_at is not null then
    raise exception 'EXECUTION_ATTEMPT_NOT_RESOLVABLE' using errcode = 'P0001';
  end if;
  select p.* into v_permit from private.execution_send_permits p
   where p.workspace_id = p_workspace_id and p.permit_id = p_permit_id
     and p.attempt_id = p_attempt_id for update;
  if not found or v_permit.state <> 'consumed' or v_permit.worker_id <> p_worker
     or v_permit.lease_fence <> p_lease_fence or v_permit.request_proof_digest <> p_request_proof_digest
     or v_permit.route_binding_digest <> v_attempt.route_binding_digest
     or v_permit.consumed_at is null or p_consumed_at > v_permit.consumed_at
     or v_permit.consumed_at - p_consumed_at >= interval '1 millisecond'
     or v_permit.consumed_at >= v_attempt.deadline_at
     or exists (select 1 from private.execution_credential_leases l
       where l.workspace_id = p_workspace_id and l.permit_id = p_permit_id) then
    raise exception 'EXECUTION_SEND_PERMIT_NOT_RESOLVABLE' using errcode = 'P0001';
  end if;

  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_node.credential_source_kind not in ('byok_entitlement','managed_pool_grant')
     or v_node.grant_ref is distinct from p_authorization_ref
     or v_node.credential_epoch is null then
    raise exception 'EXECUTION_CREDENTIAL_ROUTE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_node.credential_source_kind = 'byok_entitlement' then
    v_authority := private.read_execution_byok_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    v_secret_ref := v_authority#>>'{currentByokSource,credentialHandle,id}';
    -- The current BYOK authority reader proves handle owner, epoch, binding,
    -- entitlement, deployment, operation, quote pin, route, and run scope.
    select h.secret_ref into v_secret_ref from public.credential_handles h
      join public.registry_providers provider on provider.provider_key = h.provider_id
        and provider.id::text = v_attempt.request_proof_body->>'providerId'
      join public.registry_effective_route_bindings b
        on b.workspace_id = h.workspace_id and b.credential_handle_id = h.id
       and b.credential_epoch = h.epoch and b.owner_id = h.owner_id
     where b.workspace_id = p_workspace_id and b.binding_id = p_authorization_ref
       and b.deployment_revision_id = v_node.deployment_revision_id
       and h.epoch = v_node.credential_epoch and h.state = 'active'
       and provider.id = (v_attempt.request_proof_body->>'providerId')::uuid;
    if v_secret_ref is null then raise exception 'EXECUTION_CREDENTIAL_SOURCE_REVOKED' using errcode = 'P0001'; end if;
    v_source_kind := 'byok_entitlement';
  else
    v_authority := private.read_execution_managed_grant_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    select m.vault_secret_id into v_secret_id from private.managed_pool_credential_secret_refs m
     where m.grant_key = p_authorization_ref and m.epoch = v_node.credential_epoch
       and m.deployment_revision_id = v_node.deployment_revision_id
       and m.provider_id::text = v_attempt.request_proof_body->>'providerId';
    if v_secret_id is null then raise exception 'EXECUTION_CREDENTIAL_SOURCE_REVOKED' using errcode = 'P0001'; end if;
    v_source_kind := 'managed_pool_grant';
  end if;

  v_operation := v_attempt.request_proof_body->>'operation';
  v_provider_id := (v_attempt.request_proof_body->>'providerId')::uuid;
  v_epoch := v_node.credential_epoch;
  if v_secret_id is null then
    if v_secret_ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
      raise exception 'EXECUTION_CREDENTIAL_VAULT_REFERENCE_INVALID' using errcode = 'P0001';
    end if;
    v_secret_id := v_secret_ref::uuid;
  end if;
  select d.decrypted_secret into v_secret from vault.decrypted_secrets d where d.id = v_secret_id;
  if not found or v_secret is null or length(v_secret) not between 1 and 16384
     or v_secret ~ '[[:space:][:cntrl:]]' then
    raise exception 'EXECUTION_CREDENTIAL_VAULT_SECRET_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_expires_at := least(v_attempt.deadline_at, v_now + interval '120 seconds');
  if v_expires_at <= v_now then raise exception 'EXECUTION_CREDENTIAL_DEADLINE_EXPIRED' using errcode = 'P0001'; end if;
  insert into private.execution_credential_leases(
    workspace_id,lease_id,permit_id,attempt_id,worker_id,execution_job_id,lease_fence,
    authorization_ref,credential_source_kind,provider_id,operation,credential_epoch,
    route_binding_digest,acquired_at,expires_at
  ) values (
    p_workspace_id,v_lease_id,p_permit_id,p_attempt_id,p_worker,p_execution_job_id,p_lease_fence,
    p_authorization_ref,v_source_kind,v_provider_id,v_operation,v_epoch,
    v_attempt.route_binding_digest,v_now,v_expires_at
  );
  v_metadata := jsonb_build_object(
    'schemaVersion',1,'leaseId',v_lease_id,'permitId',p_permit_id,
    'authorizationRef',p_authorization_ref,'credentialSourceKind',v_source_kind,
    'operation',v_operation,'providerId',v_provider_id,'credentialEpoch',v_epoch::text,
    'routeBindingDigest',v_attempt.route_binding_digest,
    'acquiredAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAtUtc',to_char(v_expires_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
  return jsonb_build_object('schemaVersion',1,'metadata',v_metadata,'bearerToken',v_secret);
end
$$;

create function private.release_execution_vault_credential_lease(
  p_worker uuid,
  p_lease_id uuid,
  p_permit_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_lease private.execution_credential_leases%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if p_worker is null or p_lease_id is null or p_permit_id is null then
    raise exception 'EXECUTION_CREDENTIAL_RELEASE_INVALID' using errcode = 'P0001';
  end if;
  select l.* into v_lease from private.execution_credential_leases l
   where l.lease_id = p_lease_id and l.permit_id = p_permit_id and l.worker_id = p_worker
   for update;
  if not found then raise exception 'EXECUTION_CREDENTIAL_LEASE_NOT_FOUND' using errcode = 'P0001'; end if;
  if v_lease.state = 'leased' then
    update private.execution_credential_leases set
      state = case when expires_at <= v_now then 'expired' else 'released' end,
      released_at = case when expires_at <= v_now then null else v_now end
     where workspace_id = v_lease.workspace_id and lease_id = v_lease.lease_id;
  end if;
  return jsonb_build_object('schemaVersion',1,'leaseId',p_lease_id,'permitId',p_permit_id,'released',true);
end
$$;

create function private.expire_execution_vault_credential_lease(p_lease_id uuid)
returns boolean language sql security definer set search_path = '' as $$
  update private.execution_credential_leases set state = 'expired'
   where lease_id = p_lease_id and state = 'leased' and expires_at <= clock_timestamp()
  returning true
$$;

alter function private.bind_managed_pool_vault_secret(uuid,bigint,uuid) owner to noitra_rpc_owner;
alter function private.resolve_execution_vault_credential(uuid,uuid,uuid,bigint,uuid,uuid,text,uuid,timestamptz) owner to noitra_rpc_owner;
alter function private.release_execution_vault_credential_lease(uuid,uuid,uuid) owner to noitra_rpc_owner;
alter function private.expire_execution_vault_credential_lease(uuid) owner to noitra_rpc_owner;
revoke all on function private.bind_managed_pool_vault_secret(uuid,bigint,uuid),
  private.resolve_execution_vault_credential(uuid,uuid,uuid,bigint,uuid,uuid,text,uuid,timestamptz),
  private.release_execution_vault_credential_lease(uuid,uuid,uuid),
  private.expire_execution_vault_credential_lease(uuid)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.bind_managed_pool_vault_secret(uuid,bigint,uuid) to noitra_registry_operator;
grant execute on function private.resolve_execution_vault_credential(uuid,uuid,uuid,bigint,uuid,uuid,text,uuid,timestamptz),
  private.release_execution_vault_credential_lease(uuid,uuid,uuid) to noitra_worker;
grant execute on function private.expire_execution_vault_credential_lease(uuid) to noitra_worker;
reset role;
