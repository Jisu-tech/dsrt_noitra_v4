-- Persist the exact digest-linked billing classification consumed by the
-- route cost model. A tariff without this row is not priceable by the router.

create function private.valid_tariff_charge_rules_body_v1(p_body jsonb)
returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  v_rules jsonb;
  v_rule jsonb;
  v_treatment jsonb;
  v_evidence jsonb;
  v_parent jsonb;
  v_category text;
  v_scope text;
  v_unit text;
  v_previous_category text;
  v_previous_scope text;
  v_previous_unit text;
  v_treatment_kind text;
  v_evidence_id text;
  v_previous_evidence_id text;
  v_index integer := 0;
begin
  if p_body is null or jsonb_typeof(p_body) is distinct from 'object'
     or (p_body - array['schemaVersion','tariffId','rules']) <> '{}'::jsonb
     or not (p_body ?& array['schemaVersion','tariffId','rules'])
     or jsonb_typeof(p_body->'schemaVersion') is distinct from 'number'
     or p_body->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_body->'tariffId') is distinct from 'string'
     or p_body->>'tariffId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;

  v_rules := p_body->'rules';
  if jsonb_typeof(v_rules) is distinct from 'array'
     or jsonb_array_length(v_rules) < 1 or jsonb_array_length(v_rules) > 64 then
    return false;
  end if;

  v_previous_category := null; v_previous_scope := null; v_previous_unit := null;
  for v_rule in select value from jsonb_array_elements(v_rules) as item(value) loop
    v_index := v_index + 1;
    if jsonb_typeof(v_rule) is distinct from 'object'
       or (v_rule - array['canonicalCategory','unit','scope','treatment','evidenceObservationIds']) <> '{}'::jsonb
       or not (v_rule ?& array['canonicalCategory','unit','scope','treatment','evidenceObservationIds'])
       or jsonb_typeof(v_rule->'canonicalCategory') is distinct from 'string'
       or v_rule->>'canonicalCategory' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
       or jsonb_typeof(v_rule->'scope') is distinct from 'string'
       or v_rule->>'scope' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
       or jsonb_typeof(v_rule->'unit') is distinct from 'string'
       or v_rule->>'unit' not in ('token','image','audio_millisecond','request','byte','millisecond','accelerator_millisecond','usd_microunit') then
      return false;
    end if;
    v_category := v_rule->>'canonicalCategory';
    v_scope := v_rule->>'scope';
    v_unit := v_rule->>'unit';
    if v_previous_category is not null
       and (v_category collate "C",v_scope collate "C",v_unit collate "C")
         <= (v_previous_category collate "C",v_previous_scope collate "C",v_previous_unit collate "C") then
      return false;
    end if;
    v_previous_category := v_category; v_previous_scope := v_scope; v_previous_unit := v_unit;

    v_treatment := v_rule->'treatment';
    if jsonb_typeof(v_treatment) is distinct from 'object'
       or jsonb_typeof(v_treatment->'kind') is distinct from 'string' then return false; end if;
    v_treatment_kind := v_treatment->>'kind';
    if v_treatment_kind = 'independently_charged' then
      if (v_treatment - array['kind','usageUnit','sku','roundingBoundary']) <> '{}'::jsonb
         or not (v_treatment ?& array['kind','usageUnit','sku','roundingBoundary'])
         or jsonb_typeof(v_treatment->'usageUnit') is distinct from 'string'
         or v_treatment->>'usageUnit' not in ('input_token','output_token','cached_input_token','reasoning_token','image','audio_second','request','tool_call','compute_second')
         or jsonb_typeof(v_treatment->'sku') is distinct from 'string'
         or v_treatment->>'sku' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
         or jsonb_typeof(v_treatment->'roundingBoundary') is distinct from 'string'
         or v_treatment->>'roundingBoundary' <> 'per_dispatch_line' then return false; end if;
    elsif v_treatment_kind = 'included_in' then
      if (v_treatment - array['kind','category','unit','scope']) <> '{}'::jsonb
         or not (v_treatment ?& array['kind','category','unit','scope'])
         or jsonb_typeof(v_treatment->'category') is distinct from 'string'
         or v_treatment->>'category' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
         or jsonb_typeof(v_treatment->'unit') is distinct from 'string'
         or v_treatment->>'unit' <> v_unit
         or jsonb_typeof(v_treatment->'scope') is distinct from 'string'
         or v_treatment->>'scope' <> v_scope
         or v_treatment->>'category' = v_category then return false; end if;
      select parent into v_parent
        from jsonb_array_elements(v_rules) as candidate(parent)
       where parent->>'canonicalCategory' = v_treatment->>'category'
         and parent->>'unit' = v_unit and parent->>'scope' = v_scope
         and parent->'treatment'->>'kind' = 'independently_charged';
      if v_parent is null then return false; end if;
    elsif v_treatment_kind = 'unknown' then
      if (v_treatment - array['kind']) <> '{}'::jsonb then return false; end if;
    else
      return false;
    end if;

    v_evidence := v_rule->'evidenceObservationIds';
    if jsonb_typeof(v_evidence) is distinct from 'array'
       or jsonb_array_length(v_evidence) < 1 or jsonb_array_length(v_evidence) > 256 then return false; end if;
    if (select count(*) from jsonb_array_elements(v_evidence))
       <> (select count(distinct value) from jsonb_array_elements_text(v_evidence) as ids(value)) then return false; end if;
    v_previous_evidence_id := null;
    for v_evidence_id in select value from jsonb_array_elements_text(v_evidence) as ids(value) loop
      if v_evidence_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         or (v_previous_evidence_id is not null and v_evidence_id collate "C" <= v_previous_evidence_id collate "C") then return false; end if;
      v_previous_evidence_id := v_evidence_id;
    end loop;
  end loop;
  return true;
exception when others then
  return false;
end
$$;

create table public.registry_tariff_charge_rule_sets (
  tariff_revision_id uuid primary key references public.tariff_revisions(id) on delete restrict,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  rules_body jsonb not null check (jsonb_typeof(rules_body) = 'object'
    and octet_length(convert_to(rules_body::text, 'UTF8')) <= 32768
    and private.valid_tariff_charge_rules_body_v1(rules_body)),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 32768),
  created_at timestamptz not null default clock_timestamp(),
  check (rules_body->>'tariffId' = tariff_revision_id::text),
  check (convert_from(canonical_body, 'UTF8')::jsonb = rules_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = digest)
);

create function private.validate_tariff_charge_rule_set()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_tariff public.tariff_revisions%rowtype;
  v_observation_id uuid;
begin
  select * into v_tariff from public.tariff_revisions tariff
   where tariff.id = new.tariff_revision_id for share;
  if not found or v_tariff.charge_rules_digest is distinct from new.digest
     or new.rules_body->>'tariffId' is distinct from new.tariff_revision_id::text then
    raise exception 'TARIFF_CHARGE_RULE_PIN_MISMATCH' using errcode = 'P0001';
  end if;
  for v_observation_id in
    select evidence.value::uuid
      from jsonb_array_elements(new.rules_body->'rules') as rule(value)
      cross join lateral jsonb_array_elements_text(rule.value->'evidenceObservationIds') as evidence(value)
  loop
    if not exists (select 1 from public.registry_tariff_observations source
      where source.tariff_revision_id = new.tariff_revision_id and source.observation_id = v_observation_id) then
      raise exception 'TARIFF_CHARGE_RULE_EVIDENCE_MISSING' using errcode = 'P0001';
    end if;
  end loop;
  return new;
end
$$;

create trigger registry_tariff_charge_rule_set_guard
  before insert on public.registry_tariff_charge_rule_sets
  for each row execute function private.validate_tariff_charge_rule_set();
create trigger registry_tariff_charge_rule_sets_append_only
  before update or delete on public.registry_tariff_charge_rule_sets
  for each row execute function private.reject_append_only_change();

alter table public.tariff_revisions add constraint tariff_ruleset_pin_unique
  unique (id, charge_rules_digest);
alter table public.registry_tariff_charge_rule_sets add constraint tariff_ruleset_digest_pin_fk
  foreign key (tariff_revision_id, digest)
  references public.tariff_revisions(id, charge_rules_digest) on delete restrict;

alter table public.registry_tariff_charge_rule_sets enable row level security;
revoke all on public.registry_tariff_charge_rule_sets from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on public.registry_tariff_charge_rule_sets to noitra_rpc_owner;
revoke all on function private.valid_tariff_charge_rules_body_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant execute on function private.valid_tariff_charge_rules_body_v1(jsonb) to noitra_rpc_owner;
revoke all on function private.validate_tariff_charge_rule_set()
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant execute on function private.validate_tariff_charge_rule_set() to noitra_rpc_owner;

set role noitra_rpc_owner;
create function private.publish_tariff_charge_rule_set(
  p_tariff_revision_id uuid, p_sealed_rules jsonb, p_canonical_body bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_body jsonb;
  v_existing public.registry_tariff_charge_rule_sets%rowtype;
  v_inserted boolean := false;
  v_insert_count bigint;
begin
  if p_tariff_revision_id is null or p_sealed_rules is null or p_canonical_body is null
     or jsonb_typeof(p_sealed_rules) is distinct from 'object'
     or (p_sealed_rules - array['schemaVersion','tariffId','rules','digest']) <> '{}'::jsonb
     or not (p_sealed_rules ?& array['schemaVersion','tariffId','rules','digest'])
     or octet_length(convert_to(p_sealed_rules::text, 'UTF8')) > 32768
     or jsonb_typeof(p_sealed_rules->'digest') is distinct from 'string'
     or p_sealed_rules->>'digest' !~ '^[0-9a-f]{64}$' then
    raise exception 'TARIFF_CHARGE_RULES_INVALID' using errcode = 'P0001';
  end if;
  v_body := p_sealed_rules - 'digest';
  if octet_length(p_canonical_body) not between 1 and 32768 then
    raise exception 'TARIFF_CHARGE_RULES_INVALID' using errcode = 'P0001';
  end if;
  if not private.valid_tariff_charge_rules_body_v1(v_body)
     or v_body->>'tariffId' is distinct from p_tariff_revision_id::text
     or convert_from(p_canonical_body, 'UTF8')::jsonb is distinct from v_body
     or encode(extensions.digest(p_canonical_body, 'sha256'), 'hex') is distinct from p_sealed_rules->>'digest' then
    raise exception 'TARIFF_CHARGE_RULES_INVALID' using errcode = 'P0001';
  end if;

  insert into public.registry_tariff_charge_rule_sets(tariff_revision_id, digest, rules_body, canonical_body)
  values (p_tariff_revision_id, p_sealed_rules->>'digest', v_body, p_canonical_body)
  on conflict (tariff_revision_id) do nothing;
  get diagnostics v_insert_count = row_count;
  v_inserted := v_insert_count = 1;
  select * into v_existing from public.registry_tariff_charge_rule_sets rules
   where rules.tariff_revision_id = p_tariff_revision_id for share;
  if not found then raise exception 'TARIFF_CHARGE_RULE_PERSISTENCE_FAILED' using errcode = 'P0001'; end if;
  if v_existing.digest is distinct from p_sealed_rules->>'digest'
     or v_existing.canonical_body is distinct from p_canonical_body then
    raise exception 'TARIFF_CHARGE_RULE_CONFLICT' using errcode = 'P0001';
  end if;
  return jsonb_build_object('schemaVersion',1,'tariffRevisionId',p_tariff_revision_id,
    'digest',v_existing.digest,'replayed',not v_inserted);
end
$$;
alter function private.publish_tariff_charge_rule_set(uuid,jsonb,bytea) owner to noitra_rpc_owner;
revoke all on function private.publish_tariff_charge_rule_set(uuid,jsonb,bytea)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.publish_tariff_charge_rule_set(uuid,jsonb,bytea)
  to noitra_registry_operator;
reset role;
