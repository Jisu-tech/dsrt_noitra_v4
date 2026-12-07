-- Store immutable deterministic predicate configurations under the policy-pinned
-- digest so workers never accept evaluation thresholds from an untrusted caller.
begin;

set local role noitra_rpc_owner;

create function private.valid_evaluation_predicate_config_body_v1(p_body jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_kind text;
  v_ids jsonb;
  v_item text;
  v_previous text;
  v_lower numeric;
  v_upper numeric;
  v_tolerance text;
begin
  if p_body is null or jsonb_typeof(p_body) is distinct from 'object'
     or jsonb_typeof(p_body->'schemaVersion') is distinct from 'number'
     or p_body->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_body->'predicateRevision') is distinct from 'string'
     or coalesce(p_body->>'predicateRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or jsonb_typeof(p_body->'kind') is distinct from 'string' then
    return false;
  end if;
  v_kind := p_body->>'kind';
  if v_kind = 'exact_equality' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','canonicalizationRevision','expectedValueDigest'])
       or p_body - array['schemaVersion','kind','predicateRevision','canonicalizationRevision','expectedValueDigest']::text[] <> '{}'::jsonb
       or jsonb_typeof(p_body->'canonicalizationRevision') is distinct from 'string'
       or jsonb_typeof(p_body->'expectedValueDigest') is distinct from 'string'
       or coalesce(p_body->>'canonicalizationRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or coalesce(p_body->>'expectedValueDigest','') !~ '^[0-9a-f]{64}$' then
      return false;
    end if;
    return true;
  elsif v_kind = 'coverage_set' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','requiredItemIds'])
       or p_body - array['schemaVersion','kind','predicateRevision','requiredItemIds']::text[] <> '{}'::jsonb
       or jsonb_typeof(p_body->'requiredItemIds') is distinct from 'array'
       or jsonb_array_length(p_body->'requiredItemIds') not between 1 and 256 then
      return false;
    end if;
    v_ids := p_body->'requiredItemIds';
  elsif v_kind = 'calculation_interval' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','operation','inputIds','outputUnit','lowerBound','upperBound','tolerance'])
       or p_body - array['schemaVersion','kind','predicateRevision','operation','inputIds','outputUnit','lowerBound','upperBound','tolerance']::text[] <> '{}'::jsonb
       or p_body->>'operation' not in ('sum','difference')
       or jsonb_typeof(p_body->'inputIds') is distinct from 'array'
       or jsonb_array_length(p_body->'inputIds') not between 1 and 256
       or p_body->>'operation' = 'difference' and jsonb_array_length(p_body->'inputIds') <> 2
       or coalesce(p_body->>'outputUnit','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or coalesce(p_body->>'lowerBound','') !~ '^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'
       or coalesce(p_body->>'upperBound','') !~ '^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'
       or coalesce(p_body->>'tolerance','') !~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'
       or p_body->>'lowerBound' = '-0' or p_body->>'upperBound' = '-0' or p_body->>'tolerance' = '-0' then
      return false;
    end if;
    v_lower := (p_body->>'lowerBound')::numeric;
    v_upper := (p_body->>'upperBound')::numeric;
    if v_lower > v_upper then return false; end if;
    v_ids := p_body->'inputIds';
  elsif v_kind = 'bounded_count' then
    if not (p_body ?& array['schemaVersion','kind','predicateRevision','unit','minimum','maximum'])
       or p_body - array['schemaVersion','kind','predicateRevision','unit','minimum','maximum']::text[] <> '{}'::jsonb
       or jsonb_typeof(p_body->'unit') is distinct from 'string'
       or p_body->>'unit' not in ('utf8_bytes','unicode_scalars')
       or jsonb_typeof(p_body->'minimum') is distinct from 'number'
       or jsonb_typeof(p_body->'maximum') is distinct from 'number'
       or coalesce(p_body->>'minimum','') !~ '^(0|[1-9][0-9]{0,6})$'
       or coalesce(p_body->>'maximum','') !~ '^(0|[1-9][0-9]{0,6})$' then
      return false;
    end if;
    return (p_body->>'minimum')::numeric <= 2097152
      and (p_body->>'maximum')::numeric <= 2097152
      and (p_body->>'minimum')::numeric <= (p_body->>'maximum')::numeric;
  else
    return false;
  end if;

  v_previous := null;
  if exists (select 1 from jsonb_array_elements(v_ids) x(value) where jsonb_typeof(x.value) is distinct from 'string') then
    return false;
  end if;
  for v_item in select jsonb_array_elements_text(v_ids) loop
    if v_item is null or v_item !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
       or v_previous is not null and v_previous collate "C" >= v_item collate "C" then
      return false;
    end if;
    v_previous := v_item;
  end loop;
  return true;
end
$$;

create table private.evaluation_predicate_configs (
  config_digest text primary key check (config_digest ~ '^[0-9a-f]{64}$'),
  predicate_kind text not null check (predicate_kind in ('exact_equality','coverage_set','calculation_interval','bounded_count')),
  predicate_revision text not null check (predicate_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  config_body jsonb not null check (jsonb_typeof(config_body) = 'object'
    and octet_length(convert_to(config_body::text,'UTF8')) <= 1048576),
  canonical_config_body bytea not null check (octet_length(canonical_config_body) between 1 and 1048576),
  published_by uuid not null,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  unique (config_digest,predicate_kind,predicate_revision),
  check (config_body->>'kind' = predicate_kind
    and config_body->>'predicateRevision' = predicate_revision
    and private.valid_evaluation_predicate_config_body_v1(config_body)),
  check (convert_from(canonical_config_body,'UTF8')::jsonb = config_body),
  check (encode(extensions.digest(canonical_config_body,'sha256'),'hex') = config_digest)
);
create trigger evaluation_predicate_configs_append_only before update or delete
  on private.evaluation_predicate_configs for each row execute function private.reject_append_only_change();
alter table private.evaluation_predicate_configs enable row level security;
revoke all on private.evaluation_predicate_configs from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert on private.evaluation_predicate_configs to noitra_rpc_owner;

create function private.publish_evaluation_predicate_config_v1(
  p_config_body jsonb,p_canonical_config_body bytea,p_config_digest text,p_actor_id uuid,p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_existing private.evaluation_predicate_configs%rowtype;
  v_kind text;
  v_revision text;
begin
  if p_config_body is null or not private.valid_evaluation_predicate_config_body_v1(p_config_body)
     or p_canonical_config_body is null
     or convert_from(p_canonical_config_body,'UTF8')::jsonb is distinct from p_config_body
     or p_config_digest is null or p_config_digest !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(p_canonical_config_body,'sha256'),'hex') is distinct from p_config_digest
     or p_actor_id is null or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_EVALUATION_PREDICATE_CONFIG' using errcode = 'P0001';
  end if;
  v_kind := p_config_body->>'kind';
  v_revision := p_config_body->>'predicateRevision';
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('evaluation-predicate-config:'||p_config_digest,0));
  select * into v_existing from private.evaluation_predicate_configs c where c.config_digest=p_config_digest;
  if found then
    if v_existing.config_body=p_config_body and v_existing.canonical_config_body=p_canonical_config_body
       and v_existing.published_by=p_actor_id and v_existing.reason_code=p_reason_code then
      return jsonb_build_object('schemaVersion',1,'configDigest',p_config_digest,'predicateKind',v_kind,
        'predicateRevision',v_revision,'replayed',true);
    end if;
    raise exception 'EVALUATION_PREDICATE_CONFIG_CONFLICT' using errcode = 'P0001';
  end if;
  insert into private.evaluation_predicate_configs(config_digest,predicate_kind,predicate_revision,
    config_body,canonical_config_body,published_by,reason_code)
  values (p_config_digest,v_kind,v_revision,p_config_body,p_canonical_config_body,p_actor_id,p_reason_code);
  return jsonb_build_object('schemaVersion',1,'configDigest',p_config_digest,'predicateKind',v_kind,
    'predicateRevision',v_revision,'replayed',false);
end
$$;

create function private.read_evaluation_predicate_configs_v1(p_config_digests text[])
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_count integer;
  v_checked_at timestamptz := clock_timestamp();
begin
  if p_config_digests is null or coalesce(cardinality(p_config_digests),0) > 256
     or coalesce(array_ndims(p_config_digests),1) <> 1
     or exists (select 1 from unnest(p_config_digests) d where d is null or d !~ '^[0-9a-f]{64}$')
     or (select count(*) from unnest(p_config_digests) d) <> (select count(distinct d) from unnest(p_config_digests) d) then
    return null;
  end if;
  select count(*)::integer into v_count from private.evaluation_predicate_configs c
   where c.config_digest = any(p_config_digests);
  if v_count <> cardinality(p_config_digests) then return null; end if;
  return jsonb_build_object('schemaVersion',1,
    'checkedAtUtc',to_char(v_checked_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'configs',coalesce((select jsonb_agg(jsonb_build_object(
      'configDigest',c.config_digest,'predicateKind',c.predicate_kind,'predicateRevision',c.predicate_revision,
      'configBody',c.config_body) order by c.config_digest)
      from private.evaluation_predicate_configs c where c.config_digest=any(p_config_digests)),'[]'::jsonb));
end
$$;

create function private.validate_evaluation_policy_predicate_configs_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_definition jsonb; v_kind text; v_digest text; v_revision text;
begin
  for v_definition in select d.value from jsonb_array_elements(new.policy_body->'definitions') d(value) loop
    v_kind := v_definition->'acceptancePredicate'->>'kind';
    v_digest := v_definition->'acceptancePredicate'->>'configDigest';
    v_revision := v_definition->'acceptancePredicate'->>'revision';
    if v_kind in ('exact_equality','coverage_set','calculation_interval','bounded_count')
       and not exists (select 1 from private.evaluation_predicate_configs c
         where c.config_digest=v_digest and c.predicate_kind=v_kind and c.predicate_revision=v_revision) then
      raise exception 'EVALUATION_PREDICATE_CONFIG_NOT_REGISTERED' using errcode = '23503';
    end if;
  end loop;
  return new;
end
$$;
grant execute on function private.validate_evaluation_policy_predicate_configs_v1() to postgres;
reset role;
create trigger evaluation_policy_predicate_config_authority before insert
  on private.evaluation_gate_policy_revisions for each row
  execute function private.validate_evaluation_policy_predicate_configs_v1();
set local role noitra_rpc_owner;

alter function private.valid_evaluation_predicate_config_body_v1(jsonb) owner to noitra_rpc_owner;
alter function private.publish_evaluation_predicate_config_v1(jsonb,bytea,text,uuid,text) owner to noitra_rpc_owner;
alter function private.read_evaluation_predicate_configs_v1(text[]) owner to noitra_rpc_owner;
alter function private.validate_evaluation_policy_predicate_configs_v1() owner to noitra_rpc_owner;
revoke all on function private.valid_evaluation_predicate_config_body_v1(jsonb)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.publish_evaluation_predicate_config_v1(jsonb,bytea,text,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.read_evaluation_predicate_configs_v1(text[])
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
revoke all on function private.validate_evaluation_policy_predicate_configs_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.publish_evaluation_predicate_config_v1(jsonb,bytea,text,uuid,text)
  to noitra_registry_operator;
grant execute on function private.read_evaluation_predicate_configs_v1(text[]) to noitra_worker;

reset role;
commit;
