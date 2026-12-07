-- Expose the exact approved policy revision digest alongside the quote-pinned
-- route profile. Route builders use this digest for every node/data-policy pin;
-- it is never accepted as independent caller input.

grant select on public.policy_revisions to noitra_rpc_owner;

set local role noitra_rpc_owner;

create or replace function private.read_pinned_route_policy_profile(p_quote_pins jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_policy_revision_id uuid;
  v_catalog_snapshot_id uuid;
  v_cost_model_revision_id uuid;
  v_count integer;
  v_result jsonb;
begin
  if jsonb_typeof(p_quote_pins) is distinct from 'object'
     or coalesce(p_quote_pins->>'routingPolicyRevisionId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(p_quote_pins->>'catalogSnapshotId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(p_quote_pins->>'costModelRevisionId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'ROUTE_ADMISSION_PINS_REQUIRED' using errcode = 'P0001';
  end if;

  v_policy_revision_id := (p_quote_pins->>'routingPolicyRevisionId')::uuid;
  v_catalog_snapshot_id := (p_quote_pins->>'catalogSnapshotId')::uuid;
  v_cost_model_revision_id := (p_quote_pins->>'costModelRevisionId')::uuid;

  select count(*)::integer into v_count
    from (
      select distinct profile.policy_revision_id, profile.catalog_snapshot_id
        from public.routing_policy_profiles profile
        join public.policy_revisions policy on policy.id = profile.policy_revision_id
        join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
        join public.routing_cost_model_revisions cost_model
          on cost_model.cost_model_revision_id = profile.cost_model_revision_id
         and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
         and cost_model.revision = profile.cost_model_revision
       where profile.policy_revision_id = v_policy_revision_id
         and profile.catalog_snapshot_id = v_catalog_snapshot_id
         and profile.cost_model_revision_id = v_cost_model_revision_id
         and catalog.policy_revision_id = policy.id
         and profile.route_policy->>'revision' = policy.revision
         and policy.state = 'approved'
         and catalog.expires_at > clock_timestamp()
         and cost_model.approval_state = 'approved'
         and private.valid_route_cost_model_v1(cost_model.cost_model)
    ) active_profiles;

  if v_count <> 1 then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'policyRevisionId', policy.id,
    'policyRevision', policy.revision,
    'dataPolicyDigest', policy.digest,
    'catalogSnapshotId', catalog.id,
    'catalogDigest', catalog.source_digest,
    'routePolicy', profile.route_policy,
    'routePolicyDigest', profile.route_policy_digest,
    'canonicalRoutePolicyBase64', encode(profile.canonical_route_policy, 'base64'),
    'costModelRevisionId', cost_model.cost_model_revision_id,
    'costModelRevision', cost_model.revision,
    'costModelDigest', cost_model.digest,
    'costModel', cost_model.cost_model,
    'canonicalCostModelBase64', encode(cost_model.canonical_body, 'base64')
  ) into v_result
    from public.routing_policy_profiles profile
    join public.policy_revisions policy on policy.id = profile.policy_revision_id
    join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
    join public.routing_cost_model_revisions cost_model
      on cost_model.cost_model_revision_id = profile.cost_model_revision_id
     and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
     and cost_model.revision = profile.cost_model_revision
   where profile.policy_revision_id = v_policy_revision_id
     and profile.catalog_snapshot_id = v_catalog_snapshot_id
     and profile.cost_model_revision_id = v_cost_model_revision_id
     and catalog.policy_revision_id = policy.id
     and profile.route_policy->>'revision' = policy.revision
     and policy.state = 'approved'
     and catalog.expires_at > clock_timestamp()
     and cost_model.approval_state = 'approved'
     and private.valid_route_cost_model_v1(cost_model.cost_model)
   order by catalog.id
   limit 1;

  if v_result is null then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

revoke all on function private.read_pinned_route_policy_profile(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.read_pinned_route_policy_profile(jsonb) to noitra_rpc_owner;

create function private.guard_route_decision_data_policy_digest_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_policy_digest text;
begin
  if new.decision_kind <> 'search' then return new; end if;
  select policy.digest into v_policy_digest
    from public.policy_revisions policy
   where policy.id = new.policy_revision_id and policy.state = 'approved'
   for share;
  if not found or new.decision_input->>'dataPolicyDigest' is distinct from v_policy_digest
     or jsonb_typeof(new.decision_input->'routes') is distinct from 'array'
     or exists (
       select 1 from pg_catalog.jsonb_array_elements(new.decision_input->'routes') route(value)
        where route.value->>'dataPolicyDigest' is distinct from v_policy_digest
     ) then
    raise exception 'ROUTE_DATA_POLICY_DIGEST_MISMATCH' using errcode = '23514';
  end if;
  return new;
end
$$;
alter function private.guard_route_decision_data_policy_digest_v1() owner to noitra_rpc_owner;
revoke all on function private.guard_route_decision_data_policy_digest_v1()
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.guard_route_decision_data_policy_digest_v1() to postgres;
reset role;

create trigger route_decision_data_policy_digest_guard
  before insert on public.route_decisions
  for each row execute function private.guard_route_decision_data_policy_digest_v1();
