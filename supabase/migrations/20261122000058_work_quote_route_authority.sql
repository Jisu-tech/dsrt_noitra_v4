-- Capture the current Work managed-pool authority in the quote transaction.
-- This pins a route source only; it does not authorize provider dispatch.

create function private.create_work_quote_with_route_authority(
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
  v_role text;
  v_policy uuid;
  v_budget uuid;
  v_quote uuid;
  v_expires timestamptz;
  v_quote_limit integer;
  v_quote_count integer;
  v_window timestamptz;
  v_payer_ref text;
  v_authority jsonb;
  v_pins jsonb;
begin
  if p_actor is null or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
     or p_request is null or jsonb_typeof(p_request) <> 'object' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if p_request->>'schemaVersion' is distinct from '1'
     or p_request#>>'{mode,kind}' is distinct from 'work'
     or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array'
     or coalesce(jsonb_array_length(p_request#>'{input,attachmentIds}'), -1) <> 0 then
    raise exception 'ATTACHMENTS_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_request#>'{input,text}') is distinct from 'string'
     or coalesce(length(btrim(p_request#>>'{input,text}')), 0) = 0
     or coalesce(octet_length(p_request#>>'{input,text}'), 16385) > 16384 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  perform 1 from public.workspaces w
   where w.id = p_workspace and w.state = 'active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role = 'viewer' then raise exception 'MODE_FORBIDDEN' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.mode_entitlements e
    where e.workspace_id = p_workspace and e.kind = 'work' and e.enabled) then
    raise exception 'MODE_FORBIDDEN' using errcode = 'P0001';
  end if;

  select p.id, nullif(p.policy#>>'{limits,quotesPerMinute}', '')::integer,
         p.policy->>'fixturePayerRef'
    into v_policy, v_quote_limit, v_payer_ref
    from public.policy_revisions p
   where p.revision = p_policy_revision and p.state = 'approved' and p.policy->>'profile' = 'fixture';
  if v_policy is null or v_quote_limit is null or v_quote_limit not between 1 and 1000
     or v_payer_ref is null or length(v_payer_ref) not between 1 and 120 then
    raise exception 'ADMISSION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  -- The authority reader locks the current grant rows while this transaction is open.
  -- Any missing profile or managed grant fails the quote; there is no fallback route.
  select private.read_work_quote_route_authority(p_actor, p_workspace, p_policy_revision)
    into v_authority;
  if v_authority->>'workspaceId' is distinct from p_workspace::text
     or v_authority->>'ownerId' is distinct from p_actor::text
     or v_authority#>>'{routePins,mode}' is distinct from 'work'
     or v_authority#>>'{routeProfile,policyRevisionId}' is distinct from v_policy::text
     or jsonb_typeof(v_authority->'routePins') is distinct from 'object'
     or jsonb_typeof(v_authority->'grantSources') is distinct from 'array' then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_window := date_trunc('minute', statement_timestamp());
  insert into public.quote_rate_buckets(workspace_id, user_id, window_start, request_count)
  values (p_workspace, p_actor, v_window, 1)
  on conflict (workspace_id, user_id) do update
    set window_start = case when public.quote_rate_buckets.window_start <> v_window
      then v_window else public.quote_rate_buckets.window_start end,
        request_count = case when public.quote_rate_buckets.window_start <> v_window
          then 1 else public.quote_rate_buckets.request_count + 1 end
    where public.quote_rate_buckets.window_start <> v_window
       or public.quote_rate_buckets.request_count < v_quote_limit
  returning request_count into v_quote_count;
  if not found then raise exception 'RATE_LIMITED' using errcode = 'P0001'; end if;

  select b.id into v_budget from public.budget_accounts b
   where b.workspace_id = p_workspace and b.payer_ref = v_payer_ref
     and b.resource_unit = 'request' and b.period_start <= clock_timestamp()
     and b.period_end > clock_timestamp()
     and b.limit_units - b.held_units - b.spent_units > 0
   order by b.period_end limit 1;
  if v_budget is null then raise exception 'QUOTA_EXCEEDED' using errcode = 'P0001'; end if;

  v_quote := gen_random_uuid();
  v_expires := clock_timestamp() + interval '120 seconds';
  v_pins := jsonb_build_object(
    'profile', 'fixture',
    'policyRevisionId', v_policy,
    'payerRef', v_payer_ref,
    'budgetAccountId', v_budget,
    'routingPolicyRevisionId', v_authority#>>'{routePins,routingPolicyRevisionId}',
    'catalogSnapshotId', v_authority#>>'{routePins,catalogSnapshotId}',
    'costModelRevisionId', v_authority#>>'{routePins,costModelRevisionId}',
    'routeAdmissionPins', v_authority->'routePins',
    'routeAuthoritySource', v_authority,
    'routeProfile', v_authority->'routeProfile'
  );
  insert into public.quotes(workspace_id, id, user_id, request_digest, proposal, expires_at, pins, limits)
  values (p_workspace, v_quote, p_actor, p_digest, p_request, v_expires, v_pins,
    jsonb_build_object('maxActions', 1, 'maxModelCalls', 0, 'maxRepairs', 0));

  return jsonb_build_object('schemaVersion', 1, 'quoteId', v_quote, 'expiresAt', v_expires,
    'mode', 'work', 'profile', 'fixture',
    'costBasis', 'fixture request quota; route authority pinned; no provider charge');
end
$$;

revoke all on function private.create_work_quote_with_route_authority(uuid, uuid, jsonb, text, text)
  from public, anon, authenticated, noitra_worker;
grant execute on function private.create_work_quote_with_route_authority(uuid, uuid, jsonb, text, text)
  to noitra_web;
alter function private.create_work_quote_with_route_authority(uuid, uuid, jsonb, text, text)
  owner to noitra_rpc_owner;
