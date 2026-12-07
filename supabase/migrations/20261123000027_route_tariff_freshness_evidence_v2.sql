-- Bind the approved tariff-age limit to every calibrated V2 cost receipt and
-- retain the exact freshness interval through route persistence and dispatch.
begin;

-- Keep older immutable V1 route policies readable. New V2 route decisions require
-- maxTariffAgeMs in their canonical policy body (enforced by the V2 contract below).
create or replace function private.valid_route_search_policy_v1(p_policy jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_key text;
  v_item text;
  v_seen text[];
  v_value numeric;
  v_max_items integer;
begin
  if p_policy is null or pg_catalog.jsonb_typeof(p_policy) is distinct from 'object'
     or (p_policy - array[
       'revision','minimumSampleCount','minimumConfidencePpm','minimumVerifiedPassPpm',
       'approvedVerifierRevisions','approvedLocalEvaluatorRevisions','currentRevocationEpoch',
       'maxExposureUsdMicros','maxTariffAgeMs','maxWallMs','maxSearchExpansions','maxBeamWidth',
       'maxOptionsPerNode','independentVerifierGateIds'
     ]) <> '{}'::jsonb
     or (p_policy ?& array[
       'revision','minimumSampleCount','minimumConfidencePpm','minimumVerifiedPassPpm',
       'approvedVerifierRevisions','approvedLocalEvaluatorRevisions','currentRevocationEpoch',
       'maxExposureUsdMicros','maxWallMs','maxSearchExpansions','maxBeamWidth',
       'maxOptionsPerNode','independentVerifierGateIds'
     ]) is not true
     or pg_catalog.jsonb_typeof(p_policy->'revision') is distinct from 'string'
     or pg_catalog.length(p_policy->>'revision') not between 1 and 128
     or (p_policy->>'revision') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
     or pg_catalog.jsonb_typeof(p_policy->'maxExposureUsdMicros') is distinct from 'string'
     or (p_policy->>'maxExposureUsdMicros') !~ '^(0|[1-9][0-9]{0,23})$' then
    return false;
  end if;

  if p_policy ? 'maxTariffAgeMs' then
    if pg_catalog.jsonb_typeof(p_policy->'maxTariffAgeMs') is distinct from 'number'
       or coalesce(p_policy->>'maxTariffAgeMs','') !~ '^(0|[1-9][0-9]{0,15})$'
       or (p_policy->>'maxTariffAgeMs')::numeric not between 0 and 9007199254740991 then
      return false;
    end if;
  end if;

  foreach v_key in array array[
    'minimumSampleCount','minimumConfidencePpm','minimumVerifiedPassPpm',
    'currentRevocationEpoch','maxWallMs','maxSearchExpansions','maxBeamWidth','maxOptionsPerNode'
  ] loop
    if pg_catalog.jsonb_typeof(p_policy->v_key) is distinct from 'number'
       or coalesce(p_policy->>v_key, '') !~ '^(0|[1-9][0-9]{0,15})$' then
      return false;
    end if;
    v_value := (p_policy->>v_key)::numeric;
    if (case v_key
      when 'minimumSampleCount' then v_value not between 1 and 100000000
      when 'minimumConfidencePpm' then v_value not between 1 and 999999
      when 'minimumVerifiedPassPpm' then v_value not between 0 and 1000000
      when 'currentRevocationEpoch' then v_value not between 0 and 9007199254740991
      when 'maxWallMs' then v_value not between 1 and 9007199254740991
      when 'maxSearchExpansions' then v_value not between 1 and 256
      when 'maxBeamWidth' then v_value not between 1 and 16
      when 'maxOptionsPerNode' then v_value not between 1 and 4
      else true
    end) then
      return false;
    end if;
  end loop;

  foreach v_key in array array[
    'approvedVerifierRevisions','approvedLocalEvaluatorRevisions','independentVerifierGateIds'
  ] loop
    if pg_catalog.jsonb_typeof(p_policy->v_key) is distinct from 'array' then return false; end if;
    v_max_items := case v_key when 'independentVerifierGateIds' then 32 else 64 end;
    if pg_catalog.jsonb_array_length(p_policy->v_key) > v_max_items then return false; end if;
    v_seen := array[]::text[];
    for v_item in select item.value from pg_catalog.jsonb_array_elements_text(p_policy->v_key) as item(value) loop
      if v_item is null or pg_catalog.length(v_item) not between 1 and 128
         or v_item !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
         or v_item = any(v_seen) then
        return false;
      end if;
      v_seen := pg_catalog.array_append(v_seen, v_item);
    end loop;
  end loop;
  return true;
exception when others then
  return false;
end;
$$;

create function private.validate_calibrated_route_tariff_freshness_v2()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_policy jsonb;
  v_limit numeric;
  v_envelope jsonb;
  v_observed timestamptz;
  v_evaluated timestamptz;
  v_deadline timestamptz;
  v_valid_until timestamptz;
begin
  v_policy := new.calibrated_search_input->'routeInput'->'policy';
  if pg_catalog.jsonb_typeof(v_policy) is distinct from 'object'
     or pg_catalog.jsonb_typeof(v_policy->'maxTariffAgeMs') is distinct from 'number'
     or coalesce(v_policy->>'maxTariffAgeMs','') !~ '^(0|[1-9][0-9]{0,15})$' then
    raise exception 'ROUTE_TARIFF_FRESHNESS_POLICY_REQUIRED' using errcode = 'P0001';
  end if;
  v_limit := (v_policy->>'maxTariffAgeMs')::numeric;
  if v_limit > 9007199254740991 then
    raise exception 'ROUTE_TARIFF_FRESHNESS_POLICY_INVALID' using errcode = 'P0001';
  end if;

  for v_envelope in
    select item.value from pg_catalog.jsonb_array_elements(new.calibrated_search_input->'costEnvelopes') as item(value)
  loop
    if v_envelope->>'maxTariffAgeMs' is distinct from v_policy->>'maxTariffAgeMs'
       or coalesce(v_envelope->>'tariffObservedAtUtc','') = ''
       or coalesce(v_envelope->>'evaluatedAtUtc','') = ''
       or coalesce(v_envelope->>'dispatchMustFinishByUtc','') = ''
       or coalesce(v_envelope->>'validUntilUtc','') = '' then
      raise exception 'ROUTE_TARIFF_FRESHNESS_RECEIPT_MISMATCH' using errcode = 'P0001';
    end if;
    v_observed := (v_envelope->>'tariffObservedAtUtc')::timestamptz;
    v_evaluated := (v_envelope->>'evaluatedAtUtc')::timestamptz;
    v_deadline := (v_envelope->>'dispatchMustFinishByUtc')::timestamptz;
    v_valid_until := (v_envelope->>'validUntilUtc')::timestamptz;
    if v_observed > v_evaluated or v_evaluated > v_deadline
       or extract(epoch from (v_evaluated - v_observed)) * 1000 > v_limit
       or extract(epoch from (v_deadline - v_observed)) * 1000 > v_limit
       or extract(epoch from (v_valid_until - v_observed)) * 1000 > v_limit
       or v_deadline >= v_valid_until then
      raise exception 'ROUTE_TARIFF_FRESHNESS_INTERVAL_INVALID' using errcode = 'P0001';
    end if;
  end loop;
  return new;
exception when sqlstate 'P0001' then
  raise;
when others then
  raise exception 'ROUTE_TARIFF_FRESHNESS_RECEIPT_INVALID' using errcode = 'P0001';
end;
$$;

alter function private.validate_calibrated_route_tariff_freshness_v2() owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.validate_calibrated_route_tariff_freshness_v2()
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
create trigger calibrated_route_tariff_freshness_v2_before_insert
  before insert on private.calibrated_route_selections_v2
  for each row execute function private.validate_calibrated_route_tariff_freshness_v2();

commit;
