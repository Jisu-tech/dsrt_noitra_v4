-- Keep provider reporting keys in Supabase Vault and expose them only to the
-- worker for an import it created. This does not enable settlement.
begin;

do $$
begin
  if to_regclass('vault.decrypted_secrets') is null then
    raise exception 'PROVIDER_BILLING_VAULT_NOT_READY' using errcode = '55000';
  end if;
end
$$;

grant usage on schema vault to noitra_rpc_owner;
grant select on vault.decrypted_secrets to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.provider_billing_vault_credentials (
  provider text not null check (provider in ('openai','anthropic')),
  billing_account_ref text not null check (length(billing_account_ref) between 1 and 256
    and billing_account_ref !~ '[[:cntrl:]]'),
  organization_id text not null check (length(organization_id) between 1 and 128
    and organization_id !~ '[[:space:][:cntrl:]]'),
  vault_secret_id uuid not null,
  credential_epoch bigint not null check (credential_epoch > 0),
  state text not null check (state in ('active','revoked')),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (provider,billing_account_ref),
  check ((provider='openai' and organization_id ~ '^org-[A-Za-z0-9_-]+$')
      or (provider='anthropic' and organization_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
);

create table private.provider_billing_vault_credential_events (
  event_id uuid primary key default gen_random_uuid(),
  provider text not null,
  billing_account_ref text not null,
  credential_epoch bigint not null check (credential_epoch > 0),
  event_type text not null check (event_type in ('bound','rotated','revoked')),
  actor_ref text not null check (length(actor_ref) between 1 and 256),
  occurred_at timestamptz not null default clock_timestamp(),
  unique (provider,billing_account_ref,credential_epoch),
  check (provider in ('openai','anthropic'))
);

create table private.provider_billing_vault_credential_resolutions (
  resolution_id uuid primary key default gen_random_uuid(),
  import_id uuid not null references private.provider_billing_imports(import_id) on delete restrict,
  worker_id uuid not null,
  provider text not null check (provider in ('openai','anthropic')),
  billing_account_ref text not null check (length(billing_account_ref) between 1 and 256),
  credential_epoch bigint not null check (credential_epoch > 0),
  resolved_at timestamptz not null default clock_timestamp()
);

create trigger provider_billing_vault_credential_events_append_only
  before update or delete on private.provider_billing_vault_credential_events
  for each row execute function private.reject_append_only_change();
create trigger provider_billing_vault_credential_resolutions_append_only
  before update or delete on private.provider_billing_vault_credential_resolutions
  for each row execute function private.reject_append_only_change();
alter table private.provider_billing_vault_credentials enable row level security;
alter table private.provider_billing_vault_credential_events enable row level security;
alter table private.provider_billing_vault_credential_resolutions enable row level security;
revoke all on private.provider_billing_vault_credentials,private.provider_billing_vault_credential_events,
  private.provider_billing_vault_credential_resolutions
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert,update on private.provider_billing_vault_credentials to noitra_rpc_owner;
grant insert,select on private.provider_billing_vault_credential_events to noitra_rpc_owner;
grant insert,select on private.provider_billing_vault_credential_resolutions to noitra_rpc_owner;

create function private.bind_provider_billing_vault_credential_v1(
  p_provider text,p_billing_account_ref text,p_organization_id text,p_vault_secret_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_old private.provider_billing_vault_credentials%rowtype;
  v_epoch bigint;
  v_event text;
begin
  if p_provider is null or p_provider not in ('openai','anthropic') or p_billing_account_ref is null
     or length(p_billing_account_ref) not between 1 and 256
     or p_billing_account_ref ~ '[[:cntrl:]]' or p_organization_id is null
     or p_vault_secret_id is null
     or (p_provider='openai' and p_organization_id !~ '^org-[A-Za-z0-9_-]+$')
     or (p_provider='anthropic' and p_organization_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
    raise exception 'INVALID_PROVIDER_BILLING_CREDENTIAL_BINDING' using errcode = '22023';
  end if;
  if not exists (select 1 from vault.decrypted_secrets s where s.id=p_vault_secret_id
      and length(s.decrypted_secret) between 1 and 16384
      and s.decrypted_secret !~ '[[:space:][:cntrl:]]') then
    raise exception 'PROVIDER_BILLING_VAULT_SECRET_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_old from private.provider_billing_vault_credentials c
   where c.provider=p_provider and c.billing_account_ref=p_billing_account_ref for update;
  if found and v_old.vault_secret_id=p_vault_secret_id and v_old.organization_id=p_organization_id
      and v_old.state='active' then
    return jsonb_build_object('schemaVersion',1,'provider',p_provider,
      'billingAccountRef',p_billing_account_ref,'credentialEpoch',v_old.credential_epoch::text,'replayed',true);
  end if;
  v_epoch := coalesce(v_old.credential_epoch,0)+1;
  v_event := case when v_old.provider is null then 'bound'
    when v_old.state='revoked' then 'bound' else 'rotated' end;
  insert into private.provider_billing_vault_credentials(provider,billing_account_ref,
    organization_id,vault_secret_id,credential_epoch,state,updated_at)
  values(p_provider,p_billing_account_ref,p_organization_id,p_vault_secret_id,v_epoch,'active',clock_timestamp())
  on conflict(provider,billing_account_ref) do update set organization_id=excluded.organization_id,
    vault_secret_id=excluded.vault_secret_id,credential_epoch=excluded.credential_epoch,
    state='active',updated_at=excluded.updated_at;
  insert into private.provider_billing_vault_credential_events(provider,billing_account_ref,
    credential_epoch,event_type,actor_ref)
  values(p_provider,p_billing_account_ref,v_epoch,v_event,session_user);
  return jsonb_build_object('schemaVersion',1,'provider',p_provider,
    'billingAccountRef',p_billing_account_ref,'credentialEpoch',v_epoch::text,'replayed',false);
end
$$;

create function private.revoke_provider_billing_vault_credential_v1(p_provider text,p_billing_account_ref text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_credential private.provider_billing_vault_credentials%rowtype;
begin
  if p_provider is null or p_billing_account_ref is null then
    raise exception 'INVALID_PROVIDER_BILLING_CREDENTIAL_SCOPE' using errcode = '22023';
  end if;
  select * into v_credential from private.provider_billing_vault_credentials c
   where c.provider=p_provider and c.billing_account_ref=p_billing_account_ref for update;
  if not found then raise exception 'PROVIDER_BILLING_CREDENTIAL_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_credential.state='revoked' then
    return jsonb_build_object('schemaVersion',1,'provider',p_provider,
      'billingAccountRef',p_billing_account_ref,'credentialEpoch',v_credential.credential_epoch::text,'replayed',true);
  end if;
  update private.provider_billing_vault_credentials set state='revoked',
    credential_epoch=credential_epoch+1,updated_at=clock_timestamp()
   where provider=p_provider and billing_account_ref=p_billing_account_ref returning * into v_credential;
  insert into private.provider_billing_vault_credential_events(provider,billing_account_ref,
    credential_epoch,event_type,actor_ref)
  values(p_provider,p_billing_account_ref,v_credential.credential_epoch,'revoked',session_user);
  return jsonb_build_object('schemaVersion',1,'provider',p_provider,
    'billingAccountRef',p_billing_account_ref,'credentialEpoch',v_credential.credential_epoch::text,'replayed',false);
end
$$;

create function private.resolve_provider_billing_vault_credential_v1(p_worker uuid,p_import_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_import private.provider_billing_imports%rowtype;
  v_credential private.provider_billing_vault_credentials%rowtype;
  v_secret text;
begin
  if p_worker is null or p_import_id is null then
    raise exception 'INVALID_PROVIDER_BILLING_CREDENTIAL_SCOPE' using errcode = '22023';
  end if;
  select * into v_import from private.provider_billing_imports i
   where i.import_id=p_import_id and i.created_by_worker=p_worker and i.state='receiving';
  if not found then raise exception 'PROVIDER_BILLING_IMPORT_NOT_AUTHORIZED' using errcode = 'P0001'; end if;
  select * into v_credential from private.provider_billing_vault_credentials c
   where c.provider=v_import.provider and c.billing_account_ref=v_import.billing_account_ref and c.state='active'
   for share;
  if not found then raise exception 'PROVIDER_BILLING_CREDENTIAL_UNAVAILABLE' using errcode = 'P0001'; end if;
  select s.decrypted_secret into v_secret from vault.decrypted_secrets s where s.id=v_credential.vault_secret_id;
  if not found or v_secret is null or length(v_secret) not between 1 and 16384
     or v_secret ~ '[[:space:][:cntrl:]]' then
    raise exception 'PROVIDER_BILLING_CREDENTIAL_UNAVAILABLE' using errcode = 'P0001';
  end if;
  insert into private.provider_billing_vault_credential_resolutions(
    import_id,worker_id,provider,billing_account_ref,credential_epoch)
  values(p_import_id,p_worker,v_import.provider,v_import.billing_account_ref,v_credential.credential_epoch);
  return jsonb_build_object('schemaVersion',1,'provider',v_import.provider,
    'billingAccountRef',v_import.billing_account_ref,'organizationId',v_credential.organization_id,
    'credentialEpoch',v_credential.credential_epoch::text,'bearerToken',v_secret);
end
$$;

revoke all on function private.bind_provider_billing_vault_credential_v1(text,text,text,uuid),
  private.revoke_provider_billing_vault_credential_v1(text,text),
  private.resolve_provider_billing_vault_credential_v1(uuid,uuid)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.bind_provider_billing_vault_credential_v1(text,text,text,uuid),
  private.revoke_provider_billing_vault_credential_v1(text,text) to noitra_registry_operator;
grant execute on function private.resolve_provider_billing_vault_credential_v1(uuid,uuid) to noitra_worker;

reset role;
commit;
