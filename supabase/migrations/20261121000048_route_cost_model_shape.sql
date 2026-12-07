-- N4-07: enforce the closed RouteCostModelV1 body at the database boundary.
-- This proposal is unqualified and must not be applied before the ordered migration chain passes.

set role noitra_rpc_owner;
create function private.valid_route_cost_model_v1(p_model jsonb)
returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  v_sources jsonb;
  v_source_ids jsonb;
  v_classes jsonb;
  v_item jsonb;
  v_source jsonb;
  v_id text;
  v_previous_id text;
  v_category text;
  v_scope text;
  v_unit text;
  v_previous_category text;
  v_previous_scope text;
  v_previous_unit text;
  v_source_kind text;
  v_index integer := 0;
  v_has_token_source boolean := false;
  v_observed timestamptz;
  v_valid_until timestamptz;
begin
  if p_model is null or pg_catalog.jsonb_typeof(p_model) is distinct from 'object'
     or (p_model - array['schemaVersion','revision','catalogSnapshotId','chargeRulesDigest','observedAtUtc',
       'validUntilUtc','tokenizerRevision','sourceObservationIds','usageClasses']) <> '{}'::jsonb
     or not (p_model ?& array['schemaVersion','revision','catalogSnapshotId','chargeRulesDigest','observedAtUtc',
       'validUntilUtc','tokenizerRevision','sourceObservationIds','usageClasses'])
     or pg_catalog.jsonb_typeof(p_model->'schemaVersion') is distinct from 'number'
     or p_model->>'schemaVersion' is distinct from '1'
     or pg_catalog.jsonb_typeof(p_model->'revision') is distinct from 'string'
     or p_model->>'revision' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
     or pg_catalog.jsonb_typeof(p_model->'catalogSnapshotId') is distinct from 'string'
     or p_model->>'catalogSnapshotId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or pg_catalog.jsonb_typeof(p_model->'chargeRulesDigest') is distinct from 'string'
     or p_model->>'chargeRulesDigest' !~ '^[0-9a-f]{64}$'
     or pg_catalog.jsonb_typeof(p_model->'observedAtUtc') is distinct from 'string'
     or p_model->>'observedAtUtc' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
     or pg_catalog.jsonb_typeof(p_model->'validUntilUtc') is distinct from 'string'
     or p_model->>'validUntilUtc' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$'
     or pg_catalog.jsonb_typeof(p_model->'tokenizerRevision') not in ('string','null')
     or (pg_catalog.jsonb_typeof(p_model->'tokenizerRevision') = 'string'
       and p_model->>'tokenizerRevision' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$') then
    return false;
  end if;

  v_observed := (p_model->>'observedAtUtc')::timestamptz;
  v_valid_until := (p_model->>'validUntilUtc')::timestamptz;
  if v_valid_until <= v_observed then return false; end if;

  v_source_ids := p_model->'sourceObservationIds';
  if pg_catalog.jsonb_typeof(v_source_ids) is distinct from 'array'
     or pg_catalog.jsonb_array_length(v_source_ids) < 1
     or pg_catalog.jsonb_array_length(v_source_ids) > 256 then return false; end if;
  v_previous_id := null;
  for v_id in select value from pg_catalog.jsonb_array_elements_text(v_source_ids) as source(value) loop
    if v_id is null or v_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or (v_previous_id is not null and v_id collate "C" <= v_previous_id collate "C") then return false; end if;
    v_previous_id := v_id;
  end loop;

  v_classes := p_model->'usageClasses';
  if pg_catalog.jsonb_typeof(v_classes) is distinct from 'array'
     or pg_catalog.jsonb_array_length(v_classes) < 1
     or pg_catalog.jsonb_array_length(v_classes) > 64 then return false; end if;
  v_previous_category := null; v_previous_scope := null; v_previous_unit := null;
  for v_item in select value from pg_catalog.jsonb_array_elements(v_classes) as item(value) loop
    v_index := v_index + 1;
    if pg_catalog.jsonb_typeof(v_item) is distinct from 'object'
       or (v_item - array['canonicalCategory','unit','scope','source','evidenceObservationIds']) <> '{}'::jsonb
       or not (v_item ?& array['canonicalCategory','unit','scope','source','evidenceObservationIds'])
       or pg_catalog.jsonb_typeof(v_item->'canonicalCategory') is distinct from 'string'
       or v_item->>'canonicalCategory' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
       or pg_catalog.jsonb_typeof(v_item->'scope') is distinct from 'string'
       or v_item->>'scope' !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
       or pg_catalog.jsonb_typeof(v_item->'unit') is distinct from 'string'
       or v_item->>'unit' not in ('token','image','audio_millisecond','request','byte','millisecond','accelerator_millisecond','usd_microunit') then
      return false;
    end if;
    v_category := v_item->>'canonicalCategory';
    v_scope := v_item->>'scope';
    v_unit := v_item->>'unit';
    if v_previous_category is not null and (v_category collate "C", v_scope collate "C", v_unit collate "C")
      <= (v_previous_category collate "C", v_previous_scope collate "C", v_previous_unit collate "C") then
      return false;
    end if;
    v_previous_category := v_category; v_previous_scope := v_scope; v_previous_unit := v_unit;

    v_source := v_item->'source';
    if pg_catalog.jsonb_typeof(v_source) is distinct from 'object'
       or pg_catalog.jsonb_typeof(v_source->'kind') is distinct from 'string' then return false; end if;
    v_source_kind := v_source->>'kind';
    if v_source_kind in ('input_token_upper','output_token_upper','one_per_dispatch') then
      if (v_source - array['kind']) <> '{}'::jsonb then return false; end if;
    elsif v_source_kind = 'fixed_per_dispatch_upper' then
      if (v_source - array['kind','upper']) <> '{}'::jsonb
         or not (v_source ? 'upper')
         or pg_catalog.jsonb_typeof(v_source->'upper') is distinct from 'string'
         or v_source->>'upper' !~ '^(0|[1-9][0-9]{0,23})$' then return false; end if;
    else
      return false;
    end if;
    if (v_source_kind = 'input_token_upper' and (v_category <> 'input_tokens' or v_unit <> 'token'))
       or (v_source_kind = 'output_token_upper' and (v_category <> 'output_tokens' or v_unit <> 'token'))
       or (v_source_kind = 'one_per_dispatch' and (v_category <> 'request_count' or v_unit <> 'request')) then return false; end if;
    if v_source_kind in ('input_token_upper','output_token_upper') then v_has_token_source := true; end if;

    v_sources := v_item->'evidenceObservationIds';
    if pg_catalog.jsonb_typeof(v_sources) is distinct from 'array'
       or pg_catalog.jsonb_array_length(v_sources) < 1
       or pg_catalog.jsonb_array_length(v_sources) > 256 then return false; end if;
    v_previous_id := null;
    for v_id in select value from pg_catalog.jsonb_array_elements_text(v_sources) as source(value) loop
      if v_id is null or v_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         or (v_previous_id is not null and v_id collate "C" <= v_previous_id collate "C")
         or not (v_source_ids ? v_id) then return false; end if;
      v_previous_id := v_id;
    end loop;
  end loop;

  if v_has_token_source and pg_catalog.jsonb_typeof(p_model->'tokenizerRevision') is distinct from 'string' then return false; end if;
  return true;
exception when others then
  return false;
end
$$;

revoke all on function private.valid_route_cost_model_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant execute on function private.valid_route_cost_model_v1(jsonb) to noitra_rpc_owner;
reset role;

alter table public.routing_cost_model_revisions
  add constraint routing_cost_model_shape_v1 check (private.valid_route_cost_model_v1(cost_model)) not valid;

-- The legacy table may contain rows predating the NOT VALID constraint. Reject any such
-- profile at the read boundary until it is replaced through the approved publication path.
set role noitra_rpc_owner;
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
reset role;
