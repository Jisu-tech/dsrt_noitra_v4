-- Require policy-owned limits for every resource unit the v2 route planner
-- can reserve, so BYOK admission never queues a request that cannot be held.

begin;
set local role noitra_rpc_owner;

create or replace function private.read_work_byok_execution_exposure_policy(p_revision text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_policy jsonb;
  v_limits jsonb;
  v_resource_limits jsonb;
  v_item jsonb;
  v_run numeric;
  v_raw numeric;
  v_noitra numeric;
  v_rolling numeric;
  v_window_seconds integer;
  v_unit text;
  v_expected_unit text;
  v_per_run_units numeric;
  v_raw_units numeric;
  v_noitra_units numeric;
  v_rolling_units numeric;
  v_position integer := 0;
begin
  if p_revision is null or length(p_revision) not between 1 and 128 then
    raise exception 'BYOK_EXECUTION_POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select p.policy into v_policy
    from public.policy_revisions p
   where p.revision = p_revision and p.state = 'approved'
     and p.policy->>'profile' = 'live'
     and p.policy->>'providerCalls' = 'true'
     and p.policy->>'externalEgress' = 'true'
   for share;
  if not found then raise exception 'BYOK_EXECUTION_POLICY_UNAVAILABLE' using errcode = 'P0001'; end if;

  v_limits := v_policy->'byokExecutionExposure';
  if jsonb_typeof(v_limits) is distinct from 'object'
     or v_limits - array['schemaVersion','perRunUsdMicros','rawLaneUsdMicros','noitraLaneUsdMicros',
       'rollingWindowSeconds','rollingUsdMicros','resourceLimits']::text[] <> '{}'::jsonb
     or not (v_limits ?& array['schemaVersion','perRunUsdMicros','rawLaneUsdMicros','noitraLaneUsdMicros',
       'rollingWindowSeconds','rollingUsdMicros','resourceLimits'])
     or v_limits->>'schemaVersion' is distinct from '1'
     or coalesce(v_limits->>'perRunUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rawLaneUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'noitraLaneUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rollingUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rollingWindowSeconds','') !~ '^[1-9][0-9]{0,6}$'
     or jsonb_typeof(v_limits->'resourceLimits') is distinct from 'array'
     or jsonb_array_length(case when jsonb_typeof(v_limits->'resourceLimits') = 'array'
       then v_limits->'resourceLimits' else '[]'::jsonb end) <> 3 then
    raise exception 'BYOK_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
  end if;

  v_run := (v_limits->>'perRunUsdMicros')::numeric;
  v_raw := (v_limits->>'rawLaneUsdMicros')::numeric;
  v_noitra := (v_limits->>'noitraLaneUsdMicros')::numeric;
  v_rolling := (v_limits->>'rollingUsdMicros')::numeric;
  v_window_seconds := (v_limits->>'rollingWindowSeconds')::integer;
  if v_run > 9223372036854775807::numeric
     or v_raw > 9223372036854775807::numeric
     or v_noitra > 9223372036854775807::numeric
     or v_rolling > 9223372036854775807::numeric
     or v_window_seconds not between 60 and 2678400
     or v_raw + v_noitra > v_run
     or v_run > v_rolling then
    raise exception 'BYOK_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
  end if;

  v_resource_limits := v_limits->'resourceLimits';
  for v_item in select item.value from jsonb_array_elements(v_resource_limits) with ordinality as item(value, ordinal)
    order by item.ordinal
  loop
    v_position := v_position + 1;
    v_expected_unit := case v_position when 1 then 'token' when 2 then 'request' when 3 then 'compute_ms' else null end;
    if jsonb_typeof(v_item) is distinct from 'object'
       or v_item - array['resourceUnit','perRunUnits','rawLaneUnits','noitraLaneUnits','rollingUnits']::text[] <> '{}'::jsonb
       or not (v_item ?& array['resourceUnit','perRunUnits','rawLaneUnits','noitraLaneUnits','rollingUnits'])
       or v_item->>'resourceUnit' is distinct from v_expected_unit
       or coalesce(v_item->>'perRunUnits','') !~ '^[1-9][0-9]{0,18}$'
       or coalesce(v_item->>'rawLaneUnits','') !~ '^[1-9][0-9]{0,18}$'
       or coalesce(v_item->>'noitraLaneUnits','') !~ '^[1-9][0-9]{0,18}$'
       or coalesce(v_item->>'rollingUnits','') !~ '^[1-9][0-9]{0,18}$' then
      raise exception 'BYOK_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
    end if;
    v_unit := v_item->>'resourceUnit';
    v_per_run_units := (v_item->>'perRunUnits')::numeric;
    v_raw_units := (v_item->>'rawLaneUnits')::numeric;
    v_noitra_units := (v_item->>'noitraLaneUnits')::numeric;
    v_rolling_units := (v_item->>'rollingUnits')::numeric;
    if v_per_run_units > 9223372036854775807::numeric
       or v_raw_units > 9223372036854775807::numeric
       or v_noitra_units > 9223372036854775807::numeric
       or v_rolling_units > 9223372036854775807::numeric
       or v_raw_units + v_noitra_units > v_per_run_units
       or v_per_run_units > v_rolling_units then
      raise exception 'BYOK_EXECUTION_POLICY_INVALID' using errcode = 'P0001';
    end if;
  end loop;

  return jsonb_build_object(
    'schemaVersion', 1,
    'resourceUnit', 'provider_exposure_micros',
    'perRunUsdMicros', v_run::text,
    'rawLaneUsdMicros', v_raw::text,
    'noitraLaneUsdMicros', v_noitra::text,
    'rollingWindowSeconds', v_window_seconds,
    'rollingUsdMicros', v_rolling::text,
    'resourceLimits', v_resource_limits,
    'providerInvoiceCap', false
  );
end
$$;

commit;
