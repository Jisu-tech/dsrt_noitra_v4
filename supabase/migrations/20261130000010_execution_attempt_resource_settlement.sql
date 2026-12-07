-- Settle a BYOK model attempt's internal resource allocations from durable,
-- lease-fenced provider evidence. This is not a provider invoice posting.
begin;

grant execute on function private.reject_append_only_change() to noitra_rpc_owner;
grant select, update on private.execution_attempts, private.execution_node_jobs to noitra_rpc_owner;
grant select on private.execution_send_permits, private.execution_attempt_observations,
  private.execution_usage_cost_estimates, private.execution_exact_provider_cost_receipts to noitra_rpc_owner;
grant insert, select on private.execution_attempt_events to noitra_rpc_owner;
grant select on public.route_bound_nodes, public.route_bound_node_allocations,
  public.route_hold_allocations, public.route_allocation_movements,
  public.route_binding_invalidation_events, public.runs, public.run_lanes,
  public.jobs, public.workspaces, public.memberships to noitra_rpc_owner;
grant select, insert on public.route_allocation_movements to noitra_rpc_owner;
-- noitra_rpc_owner already owns the movement helper and therefore has EXECUTE.

-- Unknown provider acceptance can be resolved from a later durable usage receipt.
-- Permit evidence-bound release of its verified unused remainder in the ledger,
-- matching the already-authorized movement helper transition.
alter table public.route_allocation_movements
  drop constraint route_allocation_movements_check1;
alter table public.route_allocation_movements
  add constraint route_allocation_movements_check1 check (
    (allocation_id is null and from_bucket = 'free_within_lane' and to_bucket = 'released_from_hold')
    or (allocation_id is not null and (
      (from_bucket = 'free_within_lane' and to_bucket = 'allocated_to_nodes')
      or (from_bucket = 'allocated_to_nodes' and to_bucket in ('free_within_lane','attempt_in_flight','consumed_from_hold','released_from_hold'))
      or (from_bucket = 'attempt_in_flight' and to_bucket in ('free_within_lane','retained_unknown','consumed_from_hold','released_from_hold'))
      or (from_bucket = 'retained_unknown' and to_bucket in ('free_within_lane','consumed_from_hold'))
    ))
  );

set local role noitra_rpc_owner;

create table private.execution_attempt_resource_settlements (
  workspace_id uuid not null,
  attempt_id uuid not null,
  execution_job_id uuid not null,
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  route_binding_id uuid not null,
  request_proof_digest text not null check (request_proof_digest ~ '^[0-9a-f]{64}$'),
  usage_evidence_digest text not null check (usage_evidence_digest ~ '^[0-9a-f]{64}$'),
  cost_envelope_digest text not null check (cost_envelope_digest ~ '^[0-9a-f]{64}$'),
  settlement_digest text not null check (settlement_digest ~ '^[0-9a-f]{64}$'),
  request_units bigint not null check (request_units = 1),
  token_units bigint not null check (token_units >= 0),
  compute_ms bigint not null check (compute_ms >= 0),
  provider_exposure_micros bigint not null check (provider_exposure_micros >= 0),
  provider_exposure_basis text not null check (provider_exposure_basis in (
    'exact_provider_reported_request_cost','tariff_upper_bound_internal_quota')),
  provider_cost_usd_ticks numeric(32,0) check (provider_cost_usd_ticks is null or provider_cost_usd_ticks >= 0),
  receipt jsonb not null check (jsonb_typeof(receipt) = 'object'
    and octet_length(convert_to(receipt::text,'UTF8')) <= 8192),
  canonical_receipt_body bytea not null check (octet_length(canonical_receipt_body) between 1 and 8192),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, attempt_id),
  foreign key (workspace_id, attempt_id)
    references private.execution_attempts(workspace_id, attempt_id) on delete restrict,
  check (receipt->>'schemaVersion' = '1'
    and receipt->>'status' = 'settled'
    and receipt->>'settlementKind' = 'byok_internal_resource_usage'
    and receipt->>'attemptId' = attempt_id::text
    and receipt->>'requestProofDigest' = request_proof_digest
    and receipt->>'usageEvidenceDigest' = usage_evidence_digest
    and receipt->>'costEnvelopeDigest' = cost_envelope_digest
    and receipt->>'settlementDigest' = settlement_digest
    and receipt#>>'{resources,request}' = request_units::text
    and receipt#>>'{resources,token}' = token_units::text
    and receipt#>>'{resources,computeMs}' = compute_ms::text
    and receipt#>>'{resources,providerExposureMicros}' = provider_exposure_micros::text
    and receipt->>'providerExposureBasis' = provider_exposure_basis
    and receipt->>'providerCostUsdTicks' is not distinct from provider_cost_usd_ticks::text
    and ((provider_exposure_basis = 'exact_provider_reported_request_cost'
          and provider_cost_usd_ticks is not null
          and receipt->>'providerCostReceiptDigest' ~ '^[0-9a-f]{64}$')
      or (provider_exposure_basis = 'tariff_upper_bound_internal_quota'
          and provider_cost_usd_ticks is null
          and receipt->>'providerCostReceiptDigest' is null))
    and (receipt->>'costEstimateDigest' is null or receipt->>'costEstimateDigest' ~ '^[0-9a-f]{64}$')
    and (receipt->>'providerUsageDigest' is null or receipt->>'providerUsageDigest' ~ '^[0-9a-f]{64}$')
    and convert_from(canonical_receipt_body,'UTF8')::jsonb = receipt - 'settlementDigest'
    and encode(extensions.digest(canonical_receipt_body,'sha256'),'hex') = settlement_digest)
);
create trigger execution_attempt_resource_settlements_append_only
  before update or delete on private.execution_attempt_resource_settlements
  for each row execute function private.reject_append_only_change();
alter table private.execution_attempt_resource_settlements enable row level security;
revoke all on private.execution_attempt_resource_settlements
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.execution_attempt_resource_settlements to noitra_rpc_owner;

create function private.settle_byok_execution_attempt_resources_v1(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_permit private.execution_send_permits%rowtype;
  v_estimate private.execution_usage_cost_estimates%rowtype;
  v_exact private.execution_exact_provider_cost_receipts%rowtype;
  v_estimate_found boolean := false;
  v_exact_found boolean := false;
  v_existing private.execution_attempt_resource_settlements%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_allocation record;
  v_allocation_count integer := 0;
  v_movement_count integer := 0;
  v_token_component_count integer := 0;
  v_token_units numeric := 0;
  v_compute_ms numeric := 0;
  v_provider_exposure numeric;
  v_provider_cost_ticks numeric;
  v_provider_exposure_basis text;
  v_usage_evidence_digest text;
  v_cost_envelope_digest text;
  v_observation jsonb;
  v_reason text;
  v_resource text;
  v_actual numeric;
  v_unused numeric;
  v_allocated numeric;
  v_in_flight numeric;
  v_unknown numeric;
  v_free numeric;
  v_consumed numeric;
  v_released numeric;
  v_from_bucket text;
  v_settlement_digest text;
  v_receipt jsonb;
  v_receipt_body bytea;
  v_event_seq integer;
  v_allocations jsonb := '[]'::jsonb;
  v_allocation_item jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_BYOK_EXECUTION_RESOURCE_SETTLEMENT' using errcode = 'P0001';
  end if;

  select * into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.execution_kind <> 'model' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= v_now then
    raise exception 'BYOK_EXECUTION_RESOURCE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'finished' or v_attempt.finished_at is null
     or v_attempt.request_proof_body->>'credentialSourceKind' <> 'byok_entitlement'
     or v_attempt.settlement_state not in ('reserved','estimated','pending','settled') then
    raise exception 'BYOK_EXECUTION_RESOURCE_ATTEMPT_MISMATCH' using errcode = 'P0001';
  end if;

  select * into v_existing from private.execution_attempt_resource_settlements s
   where s.workspace_id = p_workspace_id and s.attempt_id = p_attempt_id;
  if found then
    if v_attempt.settlement_state <> 'settled'
       or v_existing.execution_job_id <> p_execution_job_id
       or v_existing.worker_id <> p_worker or v_existing.lease_fence <> p_lease_fence
       or v_existing.route_binding_id <> v_attempt.route_binding_id
       or v_existing.request_proof_digest <> v_attempt.request_proof_digest
       or convert_from(v_existing.canonical_receipt_body,'UTF8')::jsonb <> v_existing.receipt - 'settlementDigest'
       or encode(extensions.digest(v_existing.canonical_receipt_body,'sha256'),'hex') <> v_existing.settlement_digest then
      raise exception 'BYOK_EXECUTION_RESOURCE_REPLAY_MISMATCH' using errcode = '23514';
    end if;
    for v_allocation in
      select a.allocation_id,h.upper_units,h.resource_unit
        from public.route_bound_node_allocations a
        join public.route_hold_allocations h on h.workspace_id = a.workspace_id
          and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
          and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
          and h.resource_unit = a.resource_unit
       where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
         and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
         and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
       order by h.reservation_key collate "C",h.budget_account_id,h.resource_unit collate "C",a.allocation_id
    loop
      v_resource := v_allocation.resource_unit;
      v_actual := case v_resource
        when 'request' then v_existing.request_units
        when 'token' then v_existing.token_units
        when 'compute_ms' then v_existing.compute_ms
        when 'provider_exposure_micros' then v_existing.provider_exposure_micros
        else null end;
      if v_actual is null then raise exception 'BYOK_EXECUTION_RESOURCE_REPLAY_RESOURCE_INVALID' using errcode = '23514'; end if;
      v_unused := v_allocation.upper_units::numeric - v_actual;
      select coalesce(sum(m.units) filter (where m.to_bucket = 'allocated_to_nodes'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'allocated_to_nodes'),0::numeric),
             coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric),
             coalesce(sum(m.units) filter (where m.to_bucket = 'retained_unknown'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'retained_unknown'),0::numeric),
             coalesce(sum(m.units) filter (where m.to_bucket = 'free_within_lane'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'free_within_lane'),0::numeric),
             coalesce(sum(m.units) filter (where m.to_bucket = 'consumed_from_hold'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'consumed_from_hold'),0::numeric),
             coalesce(sum(m.units) filter (where m.to_bucket = 'released_from_hold'),0::numeric)
           - coalesce(sum(m.units) filter (where m.from_bucket = 'released_from_hold'),0::numeric)
        into v_allocated,v_in_flight,v_unknown,v_free,v_consumed,v_released
        from public.route_allocation_movements m
       where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
      if v_unused < 0
         or v_allocated <> 0 or v_in_flight <> 0 or v_unknown <> 0
         or v_free <> v_unused or v_consumed <> v_actual or v_released <> 0
         or (v_actual > 0 and not exists (
           select 1 from public.route_allocation_movements m where m.workspace_id = p_workspace_id
             and m.allocation_id = v_allocation.allocation_id
             and m.idempotency_key = 'attempt-usage-consumed:' || p_attempt_id::text || ':' || v_allocation.allocation_id::text
             and m.from_bucket in ('attempt_in_flight','retained_unknown')
             and m.to_bucket = 'consumed_from_hold' and m.units = v_actual
             and m.evidence_digest = v_existing.settlement_digest))
         or (v_unused > 0 and not exists (
           select 1 from public.route_allocation_movements m where m.workspace_id = p_workspace_id
             and m.allocation_id = v_allocation.allocation_id
             and m.idempotency_key = 'attempt-usage-unused:' || p_attempt_id::text || ':' || v_allocation.allocation_id::text
             and m.from_bucket in ('attempt_in_flight','retained_unknown')
             and m.to_bucket = 'free_within_lane' and m.units = v_unused
             and m.evidence_digest = v_existing.settlement_digest)) then
        raise exception 'BYOK_EXECUTION_RESOURCE_REPLAY_MOVEMENT_MISMATCH' using errcode = '23514';
      end if;
      v_movement_count := v_movement_count + (case when v_actual > 0 then 1 else 0 end)
        + (case when v_unused > 0 then 1 else 0 end);
    end loop;
    if v_movement_count < 1 then raise exception 'BYOK_EXECUTION_RESOURCE_REPLAY_MOVEMENTS_MISSING' using errcode = '23514'; end if;
    return v_existing.receipt || jsonb_build_object('replayed',true);
  end if;

  if v_attempt.settlement_state = 'settled' then
    raise exception 'BYOK_EXECUTION_RESOURCE_SETTLEMENT_RECORD_MISSING' using errcode = '23514';
  end if;
  if not exists (
    select 1 from public.runs r
    join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
    join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
    join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
    join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
    where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
      and l.id = v_job.lane_id and l.status in ('queued','running')
      and q.state = 'ready' and q.gate_state = 'execution') then
    raise exception 'BYOK_EXECUTION_RESOURCE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_node.execution_kind <> 'model'
     or v_node.credential_source_kind <> 'byok_entitlement' then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_ROUTE_UNSUPPORTED');
  end if;

  select p.* into v_permit from private.execution_send_permits p
   where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id
     and p.worker_id = p_worker and p.lease_fence = p_lease_fence
     and p.request_proof_digest = v_attempt.request_proof_digest and p.state = 'consumed'
   for share;
  if not found or v_permit.consumed_at is null then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_CONSUMED_PERMIT_UNAVAILABLE');
  end if;

  select e.* into v_estimate from private.execution_usage_cost_estimates e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id
     and e.execution_job_id = p_execution_job_id and e.worker_id = p_worker
     and e.lease_fence = p_lease_fence and e.route_binding_id = v_job.route_binding_id
     and e.route_binding_digest = v_attempt.route_binding_digest
     and e.node_id = v_job.node_id and e.request_proof_digest = v_attempt.request_proof_digest;
  v_estimate_found := found;
  select c.* into v_exact from private.execution_exact_provider_cost_receipts c
   where c.workspace_id = p_workspace_id and c.attempt_id = p_attempt_id
     and c.execution_job_id = p_execution_job_id and c.worker_id = p_worker
     and c.lease_fence = p_lease_fence and c.route_binding_id = v_job.route_binding_id
     and c.route_binding_digest = v_attempt.route_binding_digest
     and c.node_id = v_job.node_id and c.request_proof_digest = v_attempt.request_proof_digest;
  v_exact_found := found;
  if not v_exact_found and not v_estimate_found then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_COST_EVIDENCE_UNAVAILABLE');
  end if;

  if v_estimate_found and (
       v_estimate.attempt_id is distinct from p_attempt_id
       or v_estimate.estimate_digest is distinct from v_estimate.estimate_receipt->>'digest'
       or v_estimate.estimate_receipt->>'providerUsageDigest' is distinct from v_estimate.provider_usage_digest
       or v_estimate.estimate_receipt->>'costEnvelopeDigest' is distinct from v_estimate.cost_envelope_digest
       or v_estimate.estimate_receipt->>'routeBindingDigest' is distinct from v_attempt.route_binding_digest
       or v_estimate.request_proof_digest is distinct from v_attempt.request_proof_digest
       or v_estimate.route_binding_digest is distinct from v_attempt.route_binding_digest
       or v_estimate.node_id is distinct from v_job.node_id
       or v_estimate.measured_at > v_attempt.finished_at) then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_USAGE_ESTIMATE_SCOPE_INVALID');
  end if;
  if v_exact_found and (
       v_exact.attempt_id is distinct from p_attempt_id
       or v_exact.receipt_digest is distinct from v_exact.receipt->>'digest'
       or v_exact.receipt->>'providerCostUsdTicks' is distinct from v_exact.provider_cost_usd_ticks::text
       or v_exact.route_binding_digest is distinct from v_attempt.route_binding_digest
       or v_exact.request_proof_digest is distinct from v_attempt.request_proof_digest
       or v_exact.node_id is distinct from v_job.node_id
       or v_exact.measured_at > v_attempt.finished_at) then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_EXACT_COST_SCOPE_INVALID');
  end if;

  if v_exact_found and v_estimate_found and (
       v_exact.cost_envelope_digest is distinct from v_estimate.cost_envelope_digest
       or v_exact.request_proof_digest is distinct from v_estimate.request_proof_digest
       or v_exact.provider_id is distinct from (v_attempt.request_proof_body->>'providerId')::uuid
       or v_exact.receipt->>'providerId' is distinct from v_attempt.request_proof_body->>'providerId') then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_COST_EVIDENCE_DISAGREEMENT');
  end if;

  if v_exact_found then
    v_cost_envelope_digest := v_exact.cost_envelope_digest;
    v_provider_cost_ticks := v_exact.provider_cost_usd_ticks;
    v_provider_exposure := ceil(v_exact.provider_cost_usd_ticks / 10000);
    v_provider_exposure_basis := 'exact_provider_reported_request_cost';
    v_usage_evidence_digest := v_exact.cost_observation_digest;
    select o.metadata into v_observation from private.execution_attempt_observations o
     where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
       and o.observation_seq = v_exact.cost_observation_sequence
       and o.metadata_digest = v_exact.cost_observation_digest and o.frame_kind = 'usage'
       and o.metadata#>>'{frame,aggregation}' = 'final';
    if not found then
      return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
        'reasonCode','BYOK_RESOURCE_FINAL_USAGE_UNAVAILABLE');
    end if;
    select count(*)::integer,coalesce(sum((c.value->>'amount')::numeric),0)
      into v_token_component_count,v_token_units
      from jsonb_array_elements(v_observation#>'{frame,categories}') c(value)
     where c.value->>'unit' = 'token'
       and c.value->>'canonicalCategory' in ('input_tokens','cached_input_tokens',
         'cache_creation_input_tokens','output_tokens','reasoning_tokens');
    if exists (select 1 from jsonb_array_elements(v_observation#>'{frame,categories}') c(value)
      where c.value->>'unit' = 'token'
        and c.value->>'canonicalCategory' not in ('input_tokens','cached_input_tokens',
          'cache_creation_input_tokens','output_tokens','reasoning_tokens','provider_input_tokens_for_fit')) then
      return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
        'reasonCode','BYOK_RESOURCE_TOKEN_CATEGORY_UNSUPPORTED');
    end if;
  else
    v_cost_envelope_digest := v_estimate.cost_envelope_digest;
    v_provider_exposure := (v_estimate.estimate_receipt#>>'{estimate,upperMicros}')::numeric;
    v_provider_exposure_basis := 'tariff_upper_bound_internal_quota';
    v_usage_evidence_digest := v_estimate.provider_usage_digest;
    select count(*)::integer,coalesce(sum((c.value->>'quantity')::numeric),0)
      into v_token_component_count,v_token_units
      from jsonb_array_elements(v_estimate.estimate_receipt#>'{estimate,components}') c(value)
     where c.value->>'usageUnit' in ('input_token','cached_input_token',
       'cache_creation_input_token','output_token','reasoning_token');
    if exists (select 1 from jsonb_array_elements(v_estimate.estimate_receipt#>'{estimate,components}') c(value)
      where c.value->>'usageUnit' like '%token%'
        and c.value->>'usageUnit' not in ('input_token','cached_input_token',
          'cache_creation_input_token','output_token','reasoning_token')) then
      return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
        'reasonCode','BYOK_RESOURCE_TOKEN_CATEGORY_UNSUPPORTED');
    end if;
  end if;
  if v_token_component_count < 1 or v_token_units < 0
     or v_token_units > 9223372036854775807::numeric
     or v_provider_exposure is null or v_provider_exposure < 0
     or v_provider_exposure > 9223372036854775807::numeric then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_METER_INVALID');
  end if;

  v_compute_ms := ceil(extract(epoch from (v_attempt.finished_at - v_permit.consumed_at)) * 1000);
  if v_attempt.finished_at < v_permit.consumed_at or v_compute_ms < 0
     or v_compute_ms > 9223372036854775807::numeric then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_DISPATCH_TIME_INVALID');
  end if;

  select count(*)::integer into v_allocation_count
    from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id
      and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
      and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
      and h.resource_unit = a.resource_unit
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
  if v_allocation_count <> 4 or exists (
    select 1 from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id and h.allocation_id = a.allocation_id
    where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
      and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
      and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
      and h.resource_unit not in ('request','token','compute_ms','provider_exposure_micros')
  ) or exists (
    select resource_unit from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id and h.allocation_id = a.allocation_id
    where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
      and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
      and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
    group by resource_unit having count(*) <> 1
  ) then
    return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
      'reasonCode','BYOK_RESOURCE_ALLOCATION_SET_UNSUPPORTED');
  end if;

  -- First pass derives and validates every amount and source bucket without
  -- writing ledger rows. A later unsupported resource must not leave a partial
  -- settlement committed by a pending return.
  for v_allocation in
    select a.allocation_id,h.upper_units,h.resource_unit
      from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
     where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
       and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
       and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     order by h.reservation_key collate "C",h.budget_account_id,h.resource_unit collate "C",a.allocation_id
  loop
    v_resource := v_allocation.resource_unit;
    v_actual := case v_resource
      when 'request' then 1
      when 'token' then v_token_units
      when 'compute_ms' then v_compute_ms
      when 'provider_exposure_micros' then v_provider_exposure
      else null end;
    if v_actual is null or v_actual > v_allocation.upper_units then
      return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
        'reasonCode','BYOK_RESOURCE_USAGE_EXCEEDS_HELD_CEILING');
    end if;
    v_unused := v_allocation.upper_units::numeric - v_actual;
    select coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric),
           coalesce(sum(m.units) filter (where m.to_bucket = 'retained_unknown'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'retained_unknown'),0::numeric)
      into v_in_flight,v_unknown from public.route_allocation_movements m
     where m.workspace_id = p_workspace_id and m.allocation_id = v_allocation.allocation_id;
    if v_in_flight = v_allocation.upper_units and v_unknown = 0 then
      v_from_bucket := 'attempt_in_flight';
    elsif v_unknown = v_allocation.upper_units and v_in_flight = 0 then
      v_from_bucket := 'retained_unknown';
    else
      return jsonb_build_object('schemaVersion',1,'status','pending','attemptId',p_attempt_id,
        'reasonCode','BYOK_RESOURCE_ALLOCATION_BUCKET_UNRESOLVED');
    end if;
    v_allocations := v_allocations || jsonb_build_array(jsonb_build_object(
      'allocationId',v_allocation.allocation_id,'upperUnits',v_allocation.upper_units,
      'resourceUnit',v_resource,'actualUnits',v_actual::bigint,'unusedUnits',v_unused::bigint,
      'fromBucket',v_from_bucket));
  end loop;

  v_receipt := jsonb_build_object('schemaVersion',1,'status','settled',
    'settlementKind','byok_internal_resource_usage','attemptId',p_attempt_id,
    'requestProofDigest',v_attempt.request_proof_digest,'usageEvidenceDigest',v_usage_evidence_digest,
    'costEnvelopeDigest',v_cost_envelope_digest,
    'resources',jsonb_build_object('request','1','token',v_token_units::bigint::text,
      'computeMs',v_compute_ms::bigint::text,'providerExposureMicros',v_provider_exposure::bigint::text),
    'providerExposureBasis',v_provider_exposure_basis,
    'providerCostUsdTicks',case when v_provider_cost_ticks is null then null else v_provider_cost_ticks::text end,
    'providerCostReceiptDigest',case when v_exact_found then v_exact.receipt_digest else null end,
    'providerUsageDigest',case when v_estimate_found then v_estimate.provider_usage_digest else null end,
    'costEstimateDigest',case when v_estimate_found then v_estimate.estimate_digest else null end);
  v_receipt_body := convert_to(v_receipt::text,'UTF8');
  v_settlement_digest := encode(extensions.digest(v_receipt_body,'sha256'),'hex');
  v_receipt := v_receipt || jsonb_build_object('settlementDigest',v_settlement_digest);

  -- The final digest is known before any movement is inserted. The helper and
  -- receipt row share this transaction, so any conflict rolls all changes back.
  for v_allocation_item in select value from jsonb_array_elements(v_allocations) loop
    if (v_allocation_item->>'actualUnits')::bigint > 0 then
      perform private.move_route_allocation_units(p_workspace_id,
        (v_allocation_item->>'allocationId')::uuid,
        'attempt-usage-consumed:' || p_attempt_id::text || ':' || (v_allocation_item->>'allocationId'),
        v_allocation_item->>'fromBucket','consumed_from_hold',
        (v_allocation_item->>'actualUnits')::bigint,v_settlement_digest);
    end if;
    if (v_allocation_item->>'unusedUnits')::bigint > 0 then
      perform private.move_route_allocation_units(p_workspace_id,
        (v_allocation_item->>'allocationId')::uuid,
        'attempt-usage-unused:' || p_attempt_id::text || ':' || (v_allocation_item->>'allocationId'),
        v_allocation_item->>'fromBucket','free_within_lane',
        (v_allocation_item->>'unusedUnits')::bigint,v_settlement_digest);
    end if;
  end loop;

  insert into private.execution_attempt_resource_settlements(
    workspace_id,attempt_id,execution_job_id,worker_id,lease_fence,route_binding_id,
    request_proof_digest,usage_evidence_digest,cost_envelope_digest,settlement_digest,
    request_units,token_units,compute_ms,provider_exposure_micros,provider_exposure_basis,
    provider_cost_usd_ticks,receipt,canonical_receipt_body
  ) values (
    p_workspace_id,p_attempt_id,p_execution_job_id,p_worker,p_lease_fence,v_job.route_binding_id,
    v_attempt.request_proof_digest,v_usage_evidence_digest,v_cost_envelope_digest,v_settlement_digest,
    1,v_token_units::bigint,v_compute_ms::bigint,v_provider_exposure::bigint,v_provider_exposure_basis,
    v_provider_cost_ticks,v_receipt,v_receipt_body
  );

  update private.execution_attempts set settlement_state = 'settled',updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and settlement_state in ('reserved','estimated','pending');
  if not found then raise exception 'BYOK_EXECUTION_RESOURCE_SETTLEMENT_STATE_CONFLICT' using errcode = '40001'; end if;
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'settlement_updated',v_attempt.dispatch_state,
    v_attempt.content_state,'settled','BYOK_INTERNAL_RESOURCE_SETTLED');

  return v_receipt || jsonb_build_object('replayed',false);
end
$$;

alter function private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)
  owner to noitra_rpc_owner;
revoke all on function private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)
  to noitra_worker;

reset role;
commit;
