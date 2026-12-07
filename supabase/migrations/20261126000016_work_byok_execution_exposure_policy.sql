-- Require operator-approved, policy-owned BYOK exposure ceilings at quote
-- time. These limits govern Noitra's internal tariff exposure ledger; they do
-- not cap or represent the provider's direct invoice.

begin;
grant select on public.policy_revisions to noitra_rpc_owner;
grant select, update on public.quotes to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_work_byok_execution_exposure_policy(p_revision text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_policy jsonb;
  v_limits jsonb;
  v_run numeric;
  v_raw numeric;
  v_noitra numeric;
  v_rolling numeric;
  v_window_seconds integer;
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
       'rollingWindowSeconds','rollingUsdMicros']::text[] <> '{}'::jsonb
     or not (v_limits ?& array['schemaVersion','perRunUsdMicros','rawLaneUsdMicros','noitraLaneUsdMicros',
       'rollingWindowSeconds','rollingUsdMicros'])
     or v_limits->>'schemaVersion' is distinct from '1'
     or coalesce(v_limits->>'perRunUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rawLaneUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'noitraLaneUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rollingUsdMicros','') !~ '^[1-9][0-9]{0,18}$'
     or coalesce(v_limits->>'rollingWindowSeconds','') !~ '^[1-9][0-9]{0,6}$' then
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

  return jsonb_build_object(
    'schemaVersion', 1,
    'resourceUnit', 'provider_exposure_micros',
    'perRunUsdMicros', v_run::text,
    'rawLaneUsdMicros', v_raw::text,
    'noitraLaneUsdMicros', v_noitra::text,
    'rollingWindowSeconds', v_window_seconds,
    'rollingUsdMicros', v_rolling::text,
    'providerInvoiceCap', false
  );
end
$$;

create function private.create_live_work_byok_quote_v2(
  p_actor uuid,
  p_workspace uuid,
  p_request jsonb,
  p_digest text,
  p_policy_revision text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_quote jsonb;
  v_exposure_policy jsonb;
  v_quote_id uuid;
  v_workspace uuid;
  v_per_run numeric;
  v_route_cap numeric;
begin
  v_quote := private.create_live_work_byok_quote(p_actor,p_workspace,p_request,p_digest,p_policy_revision);
  v_quote_id := (v_quote->>'quoteId')::uuid;
  v_workspace := p_workspace;
  v_exposure_policy := private.read_work_byok_execution_exposure_policy(p_policy_revision);
  v_per_run := (v_exposure_policy->>'perRunUsdMicros')::numeric;
  select (q.pins->>'routeExposureCapUsdMicros')::numeric into v_route_cap
    from public.quotes q
   where q.workspace_id = v_workspace and q.id = v_quote_id and q.user_id = p_actor;
  if v_route_cap is null then raise exception 'LIVE_COST_CEILING_UNAVAILABLE' using errcode = 'P0001'; end if;
  if v_per_run > v_route_cap then
    raise exception 'BYOK_EXECUTION_POLICY_EXCEEDS_ROUTE_EXPOSURE' using errcode = 'P0001';
  end if;

  update public.quotes q
     set pins = q.pins || jsonb_build_object('byokExecutionExposure', v_exposure_policy)
   where q.workspace_id = v_workspace and q.id = v_quote_id and q.user_id = p_actor
     and q.pins->>'profile' = 'live'
     and q.pins->>'billingMode' = 'provider_direct_byok'
     and q.expires_at > clock_timestamp()
  returning q.id into v_quote_id;
  if not found then raise exception 'QUOTE_STALE' using errcode = 'P0001'; end if;

  return v_quote || jsonb_build_object('executionExposure',
    v_exposure_policy || jsonb_build_object('reservationStatus', 'not_reserved'));
end
$$;

alter function private.read_work_byok_execution_exposure_policy(text) owner to noitra_rpc_owner;
alter function private.create_live_work_byok_quote_v2(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
revoke all on function private.read_work_byok_execution_exposure_policy(text)
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.create_live_work_byok_quote_v2(uuid,uuid,jsonb,text,text)
  from public, anon, authenticated, noitra_worker;
grant execute on function private.read_work_byok_execution_exposure_policy(text) to noitra_rpc_owner;
grant execute on function private.create_live_work_byok_quote_v2(uuid,uuid,jsonb,text,text) to noitra_web;

reset role;
commit;
