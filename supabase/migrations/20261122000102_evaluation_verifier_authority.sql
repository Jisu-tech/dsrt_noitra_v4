-- N4-09 secret-free verifier public-key authority and current revocation reader.
-- This registry establishes which verifier key is trusted; workers still verify
-- each detached signature and must not treat receipt digests as authentication.

create table private.evaluation_verifier_keys (
  verifier_revision text not null check (verifier_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  key_id text not null check (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  algorithm text not null check (algorithm = 'ed25519'),
  public_key_spki bytea not null check (
    octet_length(public_key_spki) = 44
    and encode(substring(public_key_spki from 1 for 12), 'hex') = '302a300506032b6570032100'
  ),
  valid_from timestamptz not null,
  valid_until timestamptz not null,
  issued_by uuid not null,
  issue_reason_code text not null check (issue_reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (verifier_revision, key_id),
  check (valid_from < valid_until),
  check (valid_from = date_trunc('milliseconds', valid_from)
     and valid_until = date_trunc('milliseconds', valid_until))
);

create table private.evaluation_verifier_key_events (
  event_id uuid not null default gen_random_uuid(),
  verifier_revision text not null,
  key_id text not null,
  action text not null check (action = 'revoked'),
  actor_id uuid not null,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (event_id),
  unique (verifier_revision, key_id, action),
  foreign key (verifier_revision, key_id)
    references private.evaluation_verifier_keys(verifier_revision, key_id) on delete restrict
);
create index evaluation_verifier_key_events_current
  on private.evaluation_verifier_key_events(verifier_revision, key_id, created_at desc);

create trigger evaluation_verifier_keys_append_only before update or delete
  on private.evaluation_verifier_keys for each row execute function private.reject_append_only_change();
create trigger evaluation_verifier_key_events_append_only before update or delete
  on private.evaluation_verifier_key_events for each row execute function private.reject_append_only_change();

create function private.publish_evaluation_verifier_key(
  p_verifier_revision text,
  p_key_id text,
  p_public_key_spki bytea,
  p_valid_from timestamptz,
  p_valid_until timestamptz,
  p_actor_id uuid,
  p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_existing private.evaluation_verifier_keys%rowtype;
begin
  if p_verifier_revision is null or p_verifier_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_key_id is null or p_key_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_public_key_spki is null or octet_length(p_public_key_spki) <> 44
     or encode(substring(p_public_key_spki from 1 for 12), 'hex') <> '302a300506032b6570032100'
     or p_valid_from is null or p_valid_until is null or p_valid_from >= p_valid_until
     or p_valid_from <> date_trunc('milliseconds', p_valid_from)
     or p_valid_until <> date_trunc('milliseconds', p_valid_until)
     or p_actor_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_EVALUATION_VERIFIER_KEY' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('evaluation-verifier-key:' || p_verifier_revision || ':' || p_key_id, 0)
  );
  select * into v_existing from private.evaluation_verifier_keys k
   where k.verifier_revision = p_verifier_revision and k.key_id = p_key_id;
  if found then
    if v_existing.algorithm = 'ed25519'
       and v_existing.public_key_spki = p_public_key_spki
       and v_existing.valid_from = p_valid_from and v_existing.valid_until = p_valid_until
       and v_existing.issued_by = p_actor_id and v_existing.issue_reason_code = p_reason_code then
      return jsonb_build_object('schemaVersion', 1, 'verifierRevision', p_verifier_revision,
        'keyId', p_key_id, 'replayed', true);
    end if;
    raise exception 'EVALUATION_VERIFIER_KEY_CONFLICT' using errcode = 'P0001';
  end if;

  insert into private.evaluation_verifier_keys(
    verifier_revision, key_id, algorithm, public_key_spki,
    valid_from, valid_until, issued_by, issue_reason_code
  ) values (
    p_verifier_revision, p_key_id, 'ed25519', p_public_key_spki,
    p_valid_from, p_valid_until, p_actor_id, p_reason_code
  );
  return jsonb_build_object('schemaVersion', 1, 'verifierRevision', p_verifier_revision,
    'keyId', p_key_id, 'replayed', false);
end
$$;

create function private.revoke_evaluation_verifier_key(
  p_verifier_revision text,
  p_key_id text,
  p_actor_id uuid,
  p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_event private.evaluation_verifier_key_events%rowtype;
begin
  if p_verifier_revision is null or p_verifier_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_key_id is null or p_key_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_actor_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_EVALUATION_VERIFIER_KEY_REVOCATION' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('evaluation-verifier-key:' || p_verifier_revision || ':' || p_key_id, 0)
  );
  perform 1 from private.evaluation_verifier_keys k
   where k.verifier_revision = p_verifier_revision and k.key_id = p_key_id;
  if not found then raise exception 'EVALUATION_VERIFIER_KEY_NOT_FOUND' using errcode = 'P0001'; end if;

  select * into v_event from private.evaluation_verifier_key_events e
   where e.verifier_revision = p_verifier_revision and e.key_id = p_key_id and e.action = 'revoked';
  if found then
    if v_event.actor_id = p_actor_id and v_event.reason_code = p_reason_code then
      return jsonb_build_object('schemaVersion', 1, 'verifierRevision', p_verifier_revision,
        'keyId', p_key_id, 'revokedAtUtc', to_char(v_event.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'replayed', true);
    end if;
    raise exception 'EVALUATION_VERIFIER_KEY_ALREADY_REVOKED' using errcode = 'P0001';
  end if;

  insert into private.evaluation_verifier_key_events(
    verifier_revision, key_id, action, actor_id, reason_code
  ) values (p_verifier_revision, p_key_id, 'revoked', p_actor_id, p_reason_code)
  returning * into v_event;
  return jsonb_build_object('schemaVersion', 1, 'verifierRevision', p_verifier_revision,
    'keyId', p_key_id, 'revokedAtUtc', to_char(v_event.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'replayed', false);
end
$$;

create function private.read_evaluation_verifier_key(p_verifier_revision text, p_key_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_key private.evaluation_verifier_keys%rowtype;
  v_revoked_at timestamptz;
  v_checked_at timestamptz;
  v_checked_at_ceiling timestamptz;
begin
  if p_verifier_revision is null or p_verifier_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_key_id is null or p_key_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' then
    raise exception 'INVALID_EVALUATION_VERIFIER_KEY_READ' using errcode = 'P0001';
  end if;
  select * into v_key from private.evaluation_verifier_keys k
   where k.verifier_revision = p_verifier_revision and k.key_id = p_key_id;
  if not found then return null; end if;
  select e.created_at into v_revoked_at from private.evaluation_verifier_key_events e
   where e.verifier_revision = p_verifier_revision and e.key_id = p_key_id and e.action = 'revoked';
  v_checked_at := clock_timestamp();
  v_checked_at_ceiling := date_trunc('milliseconds', v_checked_at);
  if v_checked_at > v_checked_at_ceiling then
    v_checked_at_ceiling := v_checked_at_ceiling + interval '1 millisecond';
  end if;
  return jsonb_build_object('key', jsonb_build_object(
      'verifierRevision', v_key.verifier_revision,
      'keyId', v_key.key_id,
      'algorithm', v_key.algorithm,
      'publicKeySpkiBase64Url', rtrim(translate(encode(v_key.public_key_spki, 'base64'), '+/', '-_'), '='),
      'validFromUtc', to_char(v_key.valid_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'validUntilUtc', to_char(v_key.valid_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'revokedAtUtc', case when v_revoked_at is null then null
        else to_char(v_revoked_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end
    ), 'checkedAtUtc', to_char(v_checked_at_ceiling at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

grant select, references on private.evaluation_verifier_keys to noitra_rpc_owner;
set local role noitra_rpc_owner;
create table private.evaluation_gate_attestations (
  workspace_id uuid not null,
  evaluation_id uuid not null,
  gate_id text not null,
  verifier_revision text not null,
  key_id text not null,
  receipt_digest text not null check (receipt_digest ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz not null,
  signature_base64url text not null check (signature_base64url ~ '^[A-Za-z0-9_-]{86}$'),
  attestation jsonb not null check (jsonb_typeof(attestation) = 'object'
    and octet_length(convert_to(attestation::text, 'UTF8')) <= 4096),
  canonical_attestation bytea not null check (octet_length(canonical_attestation) between 1 and 4096),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, evaluation_id, gate_id),
  foreign key (workspace_id, evaluation_id, gate_id)
    references private.evaluation_gate_receipts(workspace_id, evaluation_id, gate_id) on delete restrict,
  foreign key (verifier_revision, key_id)
    references private.evaluation_verifier_keys(verifier_revision, key_id) on delete restrict,
  check (issued_at = date_trunc('milliseconds', issued_at)),
  check (attestation ?& array['body','signatureBase64Url']
    and attestation - array['body','signatureBase64Url']::text[] = '{}'::jsonb
    and jsonb_typeof(attestation->'body') = 'object'
    and attestation->>'signatureBase64Url' = signature_base64url
    and attestation->'body'->>'schemaVersion' = '1'
    and attestation->'body' ?& array['schemaVersion','verifierRevision','keyId','receiptDigest','issuedAtUtc']
    and (attestation->'body') - array['schemaVersion','verifierRevision','keyId','receiptDigest','issuedAtUtc']::text[] = '{}'::jsonb
    and attestation->'body'->>'verifierRevision' = verifier_revision
    and attestation->'body'->>'keyId' = key_id
    and attestation->'body'->>'receiptDigest' = receipt_digest
    and (attestation->'body'->>'issuedAtUtc')::timestamptz = issued_at),
  check (convert_from(canonical_attestation, 'UTF8')::jsonb = attestation)
);
create trigger evaluation_gate_attestations_append_only before update or delete
  on private.evaluation_gate_attestations for each row execute function private.reject_append_only_change();
reset role;

create function private.validate_evaluation_gate_attestation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_receipt private.evaluation_gate_receipts%rowtype;
  v_key private.evaluation_verifier_keys%rowtype;
  v_revoked_at timestamptz;
begin
  -- Serialize attestation persistence with operator revocation for this key.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'evaluation-verifier-key:' || new.verifier_revision || ':' || new.key_id, 0
    )
  );
  select * into v_receipt from private.evaluation_gate_receipts r
   where r.workspace_id = new.workspace_id and r.evaluation_id = new.evaluation_id
     and r.gate_id = new.gate_id;
  if not found or v_receipt.receipt_digest is distinct from new.receipt_digest
     or v_receipt.receipt_body->>'verifierRevision' is distinct from new.verifier_revision then
    raise exception 'EVALUATION_ATTESTATION_RECEIPT_MISMATCH' using errcode = '23514';
  end if;
  select * into v_key from private.evaluation_verifier_keys k
   where k.verifier_revision = new.verifier_revision and k.key_id = new.key_id;
  if not found or new.issued_at < v_key.valid_from or new.issued_at >= v_key.valid_until then
    raise exception 'EVALUATION_ATTESTATION_KEY_NOT_VALID_AT_ISSUE' using errcode = '23514';
  end if;
  select e.created_at into v_revoked_at from private.evaluation_verifier_key_events e
   where e.verifier_revision = new.verifier_revision and e.key_id = new.key_id and e.action = 'revoked';
  if (v_revoked_at is not null and new.issued_at >= v_revoked_at)
     or clock_timestamp() < v_key.valid_from
     or (v_revoked_at is not null and clock_timestamp() >= v_revoked_at) then
    raise exception 'EVALUATION_ATTESTATION_KEY_NOT_CURRENT' using errcode = '23514';
  end if;
  return new;
end
$$;
grant execute on function private.validate_evaluation_gate_attestation() to noitra_rpc_owner;
set local role noitra_rpc_owner;
create trigger evaluation_gate_attestation_authority before insert
  on private.evaluation_gate_attestations for each row execute function private.validate_evaluation_gate_attestation();
reset role;

create function private.persist_evaluation_assessment_with_attestations(
  p_workspace_id uuid,
  p_input jsonb,
  p_canonical_input bytea,
  p_input_digest text,
  p_result jsonb,
  p_canonical_result bytea,
  p_canonical_result_body bytea,
  p_canonical_receipts bytea[],
  p_result_digest text,
  p_attestations jsonb,
  p_canonical_attestations bytea[]
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_ack jsonb;
  v_evaluation_id uuid;
  v_index integer;
  v_attestation jsonb;
  v_receipt jsonb;
  v_existing private.evaluation_gate_attestations%rowtype;
begin
  if p_workspace_id is null or p_input is null or jsonb_typeof(p_input) is distinct from 'object'
     or jsonb_typeof(p_input->'receipts') is distinct from 'array' then
    raise exception 'EVALUATION_ATTESTATION_INPUT_INVALID' using errcode = 'P0001';
  end if;
  if p_attestations is null or jsonb_typeof(p_attestations) is distinct from 'array'
     or p_canonical_attestations is null then
    raise exception 'EVALUATION_ATTESTATION_SET_INVALID' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_attestations) <> jsonb_array_length(p_input->'receipts')
     or cardinality(p_canonical_attestations) <> jsonb_array_length(p_input->'receipts')
     or (cardinality(p_canonical_attestations) > 0 and array_lower(p_canonical_attestations, 1) <> 1) then
    raise exception 'EVALUATION_ATTESTATION_SET_INVALID' using errcode = 'P0001';
  end if;

  for v_index in 0..jsonb_array_length(p_input->'receipts') - 1 loop
    v_receipt := p_input->'receipts'->v_index;
    v_attestation := p_attestations->v_index;
    if convert_from(p_canonical_attestations[v_index + 1], 'UTF8')::jsonb <> v_attestation
       or v_attestation->'body'->>'receiptDigest' is distinct from v_receipt->>'digest'
       or v_attestation->'body'->>'verifierRevision' is distinct from v_receipt->'body'->>'verifierRevision'
       or v_attestation->'body'->>'keyId' is null
       or v_attestation->>'signatureBase64Url' !~ '^[A-Za-z0-9_-]{86}$' then
      raise exception 'EVALUATION_ATTESTATION_RECEIPT_MISMATCH' using errcode = '23514';
    end if;
  end loop;

  v_ack := private.persist_evaluation_assessment(
    p_workspace_id, p_input, p_canonical_input, p_input_digest,
    p_result, p_canonical_result, p_canonical_result_body,
    p_canonical_receipts, p_result_digest
  );
  v_evaluation_id := (v_ack->>'evaluationId')::uuid;

  for v_index in 0..jsonb_array_length(p_input->'receipts') - 1 loop
    v_receipt := p_input->'receipts'->v_index;
    v_attestation := p_attestations->v_index;
    insert into private.evaluation_gate_attestations(
      workspace_id, evaluation_id, gate_id, verifier_revision, key_id,
      receipt_digest, issued_at, signature_base64url, attestation, canonical_attestation
    ) values (
      p_workspace_id, v_evaluation_id, v_receipt->'body'->>'gateId',
      v_attestation->'body'->>'verifierRevision', v_attestation->'body'->>'keyId',
      v_attestation->'body'->>'receiptDigest', (v_attestation->'body'->>'issuedAtUtc')::timestamptz,
      v_attestation->>'signatureBase64Url', v_attestation,
      p_canonical_attestations[v_index + 1]
    ) on conflict (workspace_id, evaluation_id, gate_id) do nothing;

    select * into v_existing from private.evaluation_gate_attestations a
     where a.workspace_id = p_workspace_id and a.evaluation_id = v_evaluation_id
       and a.gate_id = v_receipt->'body'->>'gateId';
    if not found or v_existing.verifier_revision is distinct from v_attestation->'body'->>'verifierRevision'
       or v_existing.key_id is distinct from v_attestation->'body'->>'keyId'
       or v_existing.receipt_digest is distinct from v_attestation->'body'->>'receiptDigest'
       or v_existing.attestation is distinct from v_attestation
       or v_existing.canonical_attestation is distinct from p_canonical_attestations[v_index + 1] then
      raise exception 'EVALUATION_ATTESTATION_IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
    end if;
  end loop;
  return v_ack;
end
$$;

alter table private.evaluation_verifier_keys enable row level security;
alter table private.evaluation_verifier_key_events enable row level security;
set local role noitra_rpc_owner;
alter table private.evaluation_gate_attestations enable row level security;
revoke all on private.evaluation_gate_attestations
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on private.evaluation_gate_attestations to noitra_rpc_owner;
reset role;
revoke all on private.evaluation_verifier_keys, private.evaluation_verifier_key_events
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on private.evaluation_verifier_keys to noitra_rpc_owner;
grant select, insert on private.evaluation_verifier_key_events to noitra_rpc_owner;

revoke all on function private.publish_evaluation_verifier_key(text,text,bytea,timestamptz,timestamptz,uuid,text)
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.revoke_evaluation_verifier_key(text,text,uuid,text)
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.read_evaluation_verifier_key(text,text)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
revoke all on function private.validate_evaluation_gate_attestation()
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
set local role noitra_rpc_owner;
revoke execute on function private.persist_evaluation_assessment(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text)
  from noitra_worker;
reset role;
revoke all on function private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  from public, anon, authenticated, noitra_web;
alter function private.publish_evaluation_verifier_key(text,text,bytea,timestamptz,timestamptz,uuid,text)
  owner to noitra_rpc_owner;
alter function private.revoke_evaluation_verifier_key(text,text,uuid,text) owner to noitra_rpc_owner;
alter function private.read_evaluation_verifier_key(text,text) owner to noitra_rpc_owner;
alter function private.validate_evaluation_gate_attestation() owner to noitra_rpc_owner;
alter function private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.publish_evaluation_verifier_key(text,text,bytea,timestamptz,timestamptz,uuid,text)
  to noitra_registry_operator;
grant execute on function private.revoke_evaluation_verifier_key(text,text,uuid,text)
  to noitra_registry_operator;
grant execute on function private.read_evaluation_verifier_key(text,text) to noitra_worker;
grant execute on function private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  to noitra_worker;
reset role;
