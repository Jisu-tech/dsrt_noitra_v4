-- N4-13: verifier signing secrets are readable only through a dedicated
-- verifier capability and never through the general model worker login.
do $$
begin
  if to_regclass('vault.secrets') is null
     or to_regclass('vault.decrypted_secrets') is null then
    raise exception 'EVALUATION_VERIFIER_VAULT_NOT_READY' using errcode = '55000';
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'noitra_verifier') then
    create role noitra_verifier nologin noinherit;
  end if;
end
$$;

grant usage on schema vault to noitra_rpc_owner;
grant delete on vault.secrets to noitra_rpc_owner;
grant select on vault.decrypted_secrets to noitra_rpc_owner;
grant usage on schema private to noitra_verifier;
grant select on private.evaluation_verifier_keys, private.evaluation_verifier_key_events to noitra_rpc_owner;

set local role noitra_rpc_owner;

create table private.evaluation_verifier_vault_refs (
  verifier_revision text not null,
  key_id text not null,
  vault_secret_id uuid not null unique,
  bound_by uuid not null,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  bound_at timestamptz not null default clock_timestamp(),
  primary key (verifier_revision, key_id),
  foreign key (verifier_revision, key_id)
    references private.evaluation_verifier_keys(verifier_revision, key_id) on delete restrict
);

create table private.evaluation_verifier_secret_resolutions (
  resolution_id uuid not null default gen_random_uuid() primary key,
  verifier_revision text not null,
  key_id text not null,
  database_login name not null,
  resolved_at timestamptz not null default clock_timestamp(),
  foreign key (verifier_revision, key_id)
    references private.evaluation_verifier_keys(verifier_revision, key_id) on delete restrict
);

create trigger evaluation_verifier_vault_refs_append_only
  before update or delete on private.evaluation_verifier_vault_refs
  for each row execute function private.reject_append_only_change();
create trigger evaluation_verifier_secret_resolutions_append_only
  before update or delete on private.evaluation_verifier_secret_resolutions
  for each row execute function private.reject_append_only_change();

alter table private.evaluation_verifier_vault_refs enable row level security;
alter table private.evaluation_verifier_secret_resolutions enable row level security;
revoke all on private.evaluation_verifier_vault_refs, private.evaluation_verifier_secret_resolutions
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_verifier;
grant select, insert on private.evaluation_verifier_vault_refs to noitra_rpc_owner;
grant insert on private.evaluation_verifier_secret_resolutions to noitra_rpc_owner;

create function private.delete_revoked_evaluation_verifier_secret()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_secret_id uuid;
begin
  select r.vault_secret_id into v_secret_id from private.evaluation_verifier_vault_refs r
   where r.verifier_revision = new.verifier_revision and r.key_id = new.key_id;
  if v_secret_id is not null then
    delete from vault.secrets where id = v_secret_id;
  end if;
  return new;
end
$$;

alter function private.delete_revoked_evaluation_verifier_secret() owner to noitra_rpc_owner;
revoke all on function private.delete_revoked_evaluation_verifier_secret()
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_verifier;
grant execute on function private.delete_revoked_evaluation_verifier_secret() to postgres;
reset role;
create trigger evaluation_verifier_key_revocation_deletes_vault_secret
  after insert on private.evaluation_verifier_key_events
  for each row execute function private.delete_revoked_evaluation_verifier_secret();
set local role noitra_rpc_owner;
create function private.bind_evaluation_verifier_vault_secret(
  p_verifier_revision text,
  p_key_id text,
  p_vault_secret_id uuid,
  p_actor_id uuid,
  p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_public_key private.evaluation_verifier_keys%rowtype;
  v_secret_name text;
  v_secret text;
begin
  if p_verifier_revision is null or p_verifier_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_key_id is null or p_key_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_actor_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$'
     or p_vault_secret_id is null then
    raise exception 'INVALID_EVALUATION_VERIFIER_SECRET' using errcode = 'P0001';
  end if;

  select * into v_public_key from private.evaluation_verifier_keys k
   where k.verifier_revision = p_verifier_revision and k.key_id = p_key_id;
  if not found or exists (
    select 1 from private.evaluation_verifier_key_events e
     where e.verifier_revision = p_verifier_revision and e.key_id = p_key_id and e.action = 'revoked'
  ) then
    raise exception 'EVALUATION_VERIFIER_KEY_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if exists (select 1 from private.evaluation_verifier_vault_refs r
      where r.verifier_revision = p_verifier_revision and r.key_id = p_key_id) then
    raise exception 'EVALUATION_VERIFIER_SECRET_ALREADY_BOUND' using errcode = 'P0001';
  end if;

  v_secret_name := 'noitra_eval_verifier_' || encode(extensions.digest(
    convert_to(length(p_verifier_revision)::text || ':' || p_verifier_revision || p_key_id, 'UTF8'), 'sha256'), 'hex');
  -- Operators create the secret directly in Vault. Only its opaque ID crosses
  -- SQL; the private bytes are never sent as a database argument or written to
  -- application metadata.
  select d.decrypted_secret into v_secret from vault.decrypted_secrets d
   where d.id = p_vault_secret_id and d.name = v_secret_name;
  if v_secret is null or length(v_secret) <> 64 or v_secret !~ '^[A-Za-z0-9_-]{64}$'
     or encode(decode(translate(v_secret, '-_', '+/'), 'base64'), 'hex')
        !~ '^302e020100300506032b657004220420[0-9a-f]{64}$' then
    raise exception 'EVALUATION_VERIFIER_VAULT_SECRET_NOT_FOUND_OR_INVALID' using errcode = 'P0001';
  end if;

  insert into private.evaluation_verifier_vault_refs(
    verifier_revision, key_id, vault_secret_id, bound_by, reason_code
  ) values (p_verifier_revision, p_key_id, p_vault_secret_id, p_actor_id, p_reason_code);

  return jsonb_build_object('schemaVersion', 1, 'verifierRevision', p_verifier_revision,
    'keyId', p_key_id, 'secretBound', true);
end
$$;

create function private.resolve_evaluation_verifier_secret(
  p_verifier_revision text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_ref private.evaluation_verifier_vault_refs%rowtype;
  v_public_key private.evaluation_verifier_keys%rowtype;
  v_secret text;
  v_active_keys integer;
begin
  if not pg_catalog.pg_has_role(session_user, 'noitra_verifier', 'member')
     or session_user in ('postgres', 'service_role', 'supabase_admin') then
    raise exception 'EVALUATION_VERIFIER_LOGIN_REQUIRED' using errcode = '42501';
  end if;
  if p_verifier_revision is null or p_verifier_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' then
    raise exception 'INVALID_EVALUATION_VERIFIER_SECRET_READ' using errcode = 'P0001';
  end if;

  select count(*)::integer into v_active_keys
    from private.evaluation_verifier_keys k
    join private.evaluation_verifier_vault_refs r
      on r.verifier_revision = k.verifier_revision and r.key_id = k.key_id
   where k.verifier_revision = p_verifier_revision
     and statement_timestamp() >= k.valid_from and statement_timestamp() < k.valid_until
     and not exists (select 1 from private.evaluation_verifier_key_events e
       where e.verifier_revision = k.verifier_revision and e.key_id = k.key_id and e.action = 'revoked');
  if v_active_keys <> 1 then return null; end if;

  select k.* into v_public_key from private.evaluation_verifier_keys k
   join private.evaluation_verifier_vault_refs r
     on r.verifier_revision = k.verifier_revision and r.key_id = k.key_id
   where k.verifier_revision = p_verifier_revision
     and statement_timestamp() >= k.valid_from and statement_timestamp() < k.valid_until
     and not exists (select 1 from private.evaluation_verifier_key_events e
       where e.verifier_revision = k.verifier_revision and e.key_id = k.key_id and e.action = 'revoked');

  select * into v_ref from private.evaluation_verifier_vault_refs r
   where r.verifier_revision = v_public_key.verifier_revision and r.key_id = v_public_key.key_id;
  if not found then return null; end if;

  select d.decrypted_secret into v_secret from vault.decrypted_secrets d
   where d.id = v_ref.vault_secret_id;
  if v_secret is null or length(v_secret) <> 64 or v_secret !~ '^[A-Za-z0-9_-]{64}$'
     or encode(decode(translate(v_secret, '-_', '+/'), 'base64'), 'hex')
        !~ '^302e020100300506032b657004220420[0-9a-f]{64}$' then
    raise exception 'EVALUATION_VERIFIER_SECRET_INVALID' using errcode = 'P0001';
  end if;

  insert into private.evaluation_verifier_secret_resolutions(
    verifier_revision, key_id, database_login
  ) values (v_public_key.verifier_revision, v_public_key.key_id, session_user);
  return jsonb_build_object('keyId', v_public_key.key_id, 'privateKeyPkcs8Base64Url', v_secret);
end
$$;

alter function private.bind_evaluation_verifier_vault_secret(text,text,uuid,uuid,text) owner to noitra_rpc_owner;
alter function private.resolve_evaluation_verifier_secret(text) owner to noitra_rpc_owner;
revoke all on function private.bind_evaluation_verifier_vault_secret(text,text,uuid,uuid,text),
  private.resolve_evaluation_verifier_secret(text)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_verifier;
grant execute on function private.bind_evaluation_verifier_vault_secret(text,text,uuid,uuid,text)
  to noitra_registry_operator;
grant execute on function private.resolve_evaluation_verifier_secret(text) to noitra_verifier;
grant execute on function private.read_evaluation_verifier_key(text,text) to noitra_verifier;
revoke execute on function private.persist_evaluation_assessment_with_attestations(
  uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[]
) from noitra_worker;
grant execute on function private.persist_evaluation_assessment_with_attestations(
  uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[]
) to noitra_verifier;

reset role;
