-- Preserve the worker's verified, content-free estimate as a replayable sidecar.
-- This records an estimate; it does not post a charge or settle a reservation.
begin;

grant select, insert on private.execution_attempt_events to noitra_rpc_owner;
grant select, update on private.execution_attempts, private.execution_node_jobs to noitra_rpc_owner;
grant select on private.calibrated_route_selections_v2 to noitra_rpc_owner;
grant select on public.route_bindings, public.route_bound_nodes, public.route_decisions,
  public.route_binding_invalidation_events, public.tariff_revisions,
  public.registry_tariff_charge_rule_sets, public.runs, public.run_lanes,
  public.jobs, public.workspaces, public.memberships to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.execution_usage_cost_estimates (
  workspace_id uuid not null,
  attempt_id uuid not null,
  execution_job_id uuid not null,
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  route_binding_id uuid not null,
  route_binding_digest text not null check (route_binding_digest ~ '^[0-9a-f]{64}$'),
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  request_proof_digest text not null check (request_proof_digest ~ '^[0-9a-f]{64}$'),
  cost_envelope_digest text not null check (cost_envelope_digest ~ '^[0-9a-f]{64}$'),
  provider_usage_digest text not null check (provider_usage_digest ~ '^[0-9a-f]{64}$'),
  tariff_revision_id uuid not null,
  tariff_digest text not null check (tariff_digest ~ '^[0-9a-f]{64}$'),
  charge_rules_digest text not null check (charge_rules_digest ~ '^[0-9a-f]{64}$'),
  estimate_digest text not null check (estimate_digest ~ '^[0-9a-f]{64}$'),
  estimate_receipt jsonb not null check (jsonb_typeof(estimate_receipt) = 'object'
    and octet_length(convert_to(estimate_receipt::text,'UTF8')) <= 32768),
  canonical_estimate_body bytea not null check (octet_length(canonical_estimate_body) between 1 and 32768),
  measured_at timestamptz not null,
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, attempt_id),
  foreign key (workspace_id, attempt_id)
    references private.execution_attempts(workspace_id, attempt_id) on delete restrict,
  check (estimate_receipt->>'schemaVersion' = '1'
    and estimate_receipt->>'status' = 'bounded_estimate_within_route_reservation'
    and estimate_receipt->>'assurance' = 'content_free_provider_usage_x_pinned_tariff_bounds'
    and estimate_receipt->>'attemptId' = attempt_id::text
    and estimate_receipt->>'routeBindingDigest' = route_binding_digest
    and estimate_receipt->>'costEnvelopeDigest' = cost_envelope_digest
    and estimate_receipt->>'providerUsageDigest' = provider_usage_digest
    and estimate_receipt->>'digest' = estimate_digest
    and (estimate_receipt->>'measuredAtUtc')::timestamptz = measured_at
    and encode(extensions.digest(canonical_estimate_body,'sha256'),'hex') = estimate_digest
    and convert_from(canonical_estimate_body,'UTF8')::jsonb = estimate_receipt - 'digest'
    and estimate_receipt->'estimate'->>'tariffId' = tariff_revision_id::text
    and estimate_receipt->'estimate'->>'tariffDigest' = tariff_digest
    and estimate_receipt->'estimate'->>'chargeRulesDigest' = charge_rules_digest
    and estimate_receipt->'estimate'->>'measuredAtUtc' = estimate_receipt->>'measuredAtUtc'
    and estimate_receipt->'estimate'->>'usageDigest' = estimate_receipt->>'usageDigest')
);
create trigger execution_usage_cost_estimates_append_only
  before update or delete on private.execution_usage_cost_estimates
  for each row execute function private.reject_append_only_change();
alter table private.execution_usage_cost_estimates enable row level security;
revoke all on private.execution_usage_cost_estimates
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.execution_usage_cost_estimates to noitra_rpc_owner;

create function private.persist_execution_usage_cost_estimate_v1(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_estimate jsonb,
  p_canonical_estimate_body bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_binding record;
  v_envelope jsonb;
  v_existing private.execution_usage_cost_estimates%rowtype;
  v_seq integer;
  v_cost_envelope_digest text;
  v_usage_digest text;
  v_tariff_id uuid;
  v_tariff_digest text;
  v_rules_digest text;
  v_estimate_digest text;
  v_measured_at timestamptz;
  v_component jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or jsonb_typeof(p_estimate) is distinct from 'object'
     or p_estimate ?& array['schemaVersion','status','assurance','attemptId','routeBindingDigest',
       'costEnvelopeDigest','providerUsageDigest','usageDigest','measuredAtUtc','reservationUpperMicros','estimate','digest'] is not true
     or p_estimate - array['schemaVersion','status','assurance','attemptId','routeBindingDigest',
       'costEnvelopeDigest','providerUsageDigest','usageDigest','measuredAtUtc','reservationUpperMicros','estimate','digest']::text[] <> '{}'::jsonb
     or octet_length(p_canonical_estimate_body) not between 1 and 32768
     or p_estimate->>'schemaVersion' is distinct from '1'
     or p_estimate->>'status' is distinct from 'bounded_estimate_within_route_reservation'
     or p_estimate->>'assurance' is distinct from 'content_free_provider_usage_x_pinned_tariff_bounds'
     or p_estimate->>'attemptId' is distinct from p_attempt_id::text
     or p_estimate->>'routeBindingDigest' is null or p_estimate->>'routeBindingDigest' !~ '^[0-9a-f]{64}$'
     or p_estimate->>'costEnvelopeDigest' is null or p_estimate->>'costEnvelopeDigest' !~ '^[0-9a-f]{64}$'
     or p_estimate->>'providerUsageDigest' is null or p_estimate->>'providerUsageDigest' !~ '^[0-9a-f]{64}$'
     or p_estimate->>'usageDigest' is null or p_estimate->>'usageDigest' !~ '^[0-9a-f]{64}$'
     or p_estimate->>'digest' is null or p_estimate->>'digest' !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(p_canonical_estimate_body,'sha256'),'hex') <> p_estimate->>'digest'
     or convert_from(p_canonical_estimate_body,'UTF8')::jsonb <> p_estimate - 'digest'
     or jsonb_typeof(p_estimate->'estimate') is distinct from 'object'
     or p_estimate->'estimate' - array['ok','schemaVersion','status','tariffId','tariffDigest',
       'chargeRulesDigest','deploymentRevisionId','billingRouteDigest','measuredAtUtc','usageDigest',
       'currency','lowerMicros','upperMicros','components']::text[] <> '{}'::jsonb
     or p_estimate->'estimate'->>'ok' is distinct from 'true'
     or p_estimate->'estimate'->>'schemaVersion' is distinct from '1'
     or p_estimate->'estimate'->>'status' is distinct from 'bounded_estimate'
     or p_estimate->'estimate'->>'currency' is distinct from 'USD'
     or p_estimate->'estimate'->>'lowerMicros' is null
     or p_estimate->'estimate'->>'lowerMicros' !~ '^(0|[1-9][0-9]{0,23})$'
     or p_estimate->'estimate'->>'upperMicros' is null
     or p_estimate->'estimate'->>'upperMicros' !~ '^(0|[1-9][0-9]{0,23})$'
     or p_estimate->>'reservationUpperMicros' is null
     or p_estimate->>'reservationUpperMicros' !~ '^(0|[1-9][0-9]{0,23})$'
     or p_estimate->'estimate'->>'tariffId' is null
     or p_estimate->'estimate'->>'tariffDigest' is null
     or p_estimate->'estimate'->>'chargeRulesDigest' is null
     or p_estimate->'estimate'->>'deploymentRevisionId' is null
     or p_estimate->'estimate'->>'billingRouteDigest' is null
     or p_estimate->'estimate'->>'measuredAtUtc' is distinct from p_estimate->>'measuredAtUtc'
     or p_estimate->'estimate'->>'usageDigest' is distinct from p_estimate->>'usageDigest'
     or jsonb_typeof(p_estimate->'estimate'->'components') is distinct from 'array'
     or jsonb_array_length(p_estimate->'estimate'->'components') > 64
     or exists (select 1 from jsonb_array_elements(p_estimate->'estimate'->'components') c(value)
       where jsonb_typeof(c.value) is distinct from 'object'
         or c.value ?& array['usageUnit','sku','scope','treatment','includedInCategory','quantity',
           'lowerMicros','upperMicros','evidenceObservationIds'] is not true
         or c.value - array['usageUnit','sku','scope','treatment','includedInCategory','quantity',
           'lowerMicros','upperMicros','evidenceObservationIds']::text[] <> '{}'::jsonb
         or c.value->>'usageUnit' is null
         or c.value->>'usageUnit' not in ('input_token','output_token','cached_input_token','reasoning_token',
           'image','audio_second','request','tool_call','compute_second')
         or c.value->>'scope' is null
         or c.value->>'scope' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
         or c.value->>'treatment' is null
         or c.value->>'treatment' not in ('independently_charged','included_in')
         or jsonb_typeof(c.value->'sku') not in ('string','null')
         or jsonb_typeof(c.value->'includedInCategory') not in ('string','null')
         or (c.value->>'treatment' = 'independently_charged' and
           (c.value->'sku' = 'null'::jsonb or c.value->'includedInCategory' <> 'null'::jsonb))
         or (c.value->>'treatment' = 'included_in' and
           (c.value->'sku' <> 'null'::jsonb or c.value->'includedInCategory' = 'null'::jsonb
             or c.value->>'lowerMicros' <> '0' or c.value->>'upperMicros' <> '0'))
         or c.value->>'quantity' is null
         or c.value->>'quantity' !~ '^(0|[1-9][0-9]{0,23})$'
         or c.value->>'lowerMicros' is null
         or c.value->>'lowerMicros' !~ '^(0|[1-9][0-9]{0,23})$'
         or c.value->>'upperMicros' is null
         or c.value->>'upperMicros' !~ '^(0|[1-9][0-9]{0,23})$'
         or (c.value->>'lowerMicros')::numeric > (c.value->>'upperMicros')::numeric
         or jsonb_typeof(c.value->'evidenceObservationIds') is distinct from 'array')
     or (select coalesce(sum((c.value->>'lowerMicros')::numeric),0)
           from jsonb_array_elements(p_estimate->'estimate'->'components') c(value)
          where c.value->>'treatment' = 'independently_charged')
        <> (p_estimate->'estimate'->>'lowerMicros')::numeric
     or (select coalesce(sum((c.value->>'upperMicros')::numeric),0)
           from jsonb_array_elements(p_estimate->'estimate'->'components') c(value)
          where c.value->>'treatment' = 'independently_charged')
        <> (p_estimate->'estimate'->>'upperMicros')::numeric
     or (p_estimate->'estimate'->>'lowerMicros')::numeric > (p_estimate->'estimate'->>'upperMicros')::numeric
     or (p_estimate->'estimate'->>'upperMicros')::numeric > (p_estimate->>'reservationUpperMicros')::numeric then
    raise exception 'INVALID_EXECUTION_USAGE_COST_ESTIMATE' using errcode = '23514';
  end if;

  v_cost_envelope_digest := p_estimate->>'costEnvelopeDigest';
  v_usage_digest := p_estimate->>'providerUsageDigest';
  v_tariff_id := (p_estimate->'estimate'->>'tariffId')::uuid;
  v_tariff_digest := p_estimate->'estimate'->>'tariffDigest';
  v_rules_digest := p_estimate->'estimate'->>'chargeRulesDigest';
  v_estimate_digest := p_estimate->>'digest';
  v_measured_at := (p_estimate->>'measuredAtUtc')::timestamptz;
  if v_tariff_id is null or v_tariff_digest is null or v_rules_digest is null
     or v_measured_at is null then
    raise exception 'INVALID_EXECUTION_USAGE_COST_ESTIMATE' using errcode = '23514';
  end if;

  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found then
    raise exception 'EXECUTION_USAGE_COST_ESTIMATE_LEASE_LOST' using errcode = 'P0001';
  end if;
  v_now := clock_timestamp();
  if v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now
     or v_job.route_binding_id is null then
    raise exception 'EXECUTION_USAGE_COST_ESTIMATE_LEASE_LOST' using errcode = 'P0001';
  end if;
  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id or v_attempt.stage_generation <> v_job.stage_generation
     or v_attempt.node_id <> v_job.node_id or v_attempt.worker_id <> p_worker
     or v_attempt.lease_fence <> p_lease_fence or v_attempt.dispatch_state <> 'finished'
     or v_attempt.finished_at is null or v_attempt.finished_at < v_measured_at
     or v_attempt.route_binding_digest <> p_estimate->>'routeBindingDigest'
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_attempt.route_binding_digest
     or v_attempt.request_proof_body->>'attemptId' is distinct from p_attempt_id::text
     or v_attempt.settlement_state in ('settled','adjusted') then
    raise exception 'EXECUTION_USAGE_COST_ESTIMATE_ATTEMPT_MISMATCH' using errcode = 'P0001';
  end if;
  if not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (
       select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_USAGE_COST_ESTIMATE_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select b.route_binding_id, b.binding_digest, n.node_id, n.deployment_revision_id,
         n.tariff_revision_id, selection.calibrated_search_input
    into v_binding
    from public.route_bindings b
    join public.route_bound_nodes n on n.workspace_id = b.workspace_id
      and n.route_binding_id = b.route_binding_id and n.run_id = b.run_id
      and n.lane_id = b.lane_id and n.stage_generation = b.stage_generation
    join public.route_decisions d on d.workspace_id = b.workspace_id
      and d.route_decision_id = b.route_decision_id and d.run_id = b.run_id
      and d.lane_id = b.lane_id and d.stage_generation = b.stage_generation
      and d.status in ('selected','selected_approximate')
    join private.calibrated_route_selections_v2 selection
      on selection.workspace_id = b.workspace_id and selection.route_decision_id = b.route_decision_id
      and selection.route_binding_id = b.route_binding_id
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_job.route_binding_id
     and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
     and b.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
     and n.execution_kind = 'model'
     and n.deployment_revision_id = (v_attempt.request_proof_body->>'deploymentRevisionId')::uuid
   for share of b, n, d, selection;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_binding.binding_digest <> p_estimate->>'routeBindingDigest' then
    raise exception 'EXECUTION_USAGE_COST_ESTIMATE_ROUTE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select item.value into v_envelope
    from jsonb_array_elements(v_binding.calibrated_search_input->'costEnvelopes') item(value)
   where item.value->>'digest' = v_cost_envelope_digest
     and item.value->>'nodeId' = v_job.node_id
     and item.value->>'routeBindingDigest' = v_binding.binding_digest
     and item.value->>'deploymentRevisionId' = v_binding.deployment_revision_id::text
     and item.value->>'tariffRevisionId' = v_binding.tariff_revision_id::text;
  if not found or v_envelope->>'tariffDigest' <> v_tariff_digest
     or v_envelope->>'chargeRulesDigest' <> v_rules_digest
     or v_envelope->>'tariffRevisionId' <> v_tariff_id::text
     or v_envelope->>'billingRouteDigest' is null
     or v_envelope->>'currency' <> 'USD'
     or (p_estimate->'estimate'->>'deploymentRevisionId')::uuid <> v_binding.deployment_revision_id
     or p_estimate->'estimate'->>'billingRouteDigest' <> v_envelope->>'billingRouteDigest'
     or (p_estimate->'estimate'->>'upperMicros')::numeric > (v_envelope->>'upperBoundUsdMicros')::numeric
     or (p_estimate->>'reservationUpperMicros')::numeric < (p_estimate->'estimate'->>'upperMicros')::numeric
     or (p_estimate->>'reservationUpperMicros')::numeric <>
        (select coalesce(sum((component.value->>'upperMicrosPerDispatch')::numeric),0)
           from jsonb_array_elements(v_envelope->'components') component(value)
          where component.value->>'treatment' = 'independently_charged')
     or v_measured_at < (v_envelope->>'evaluatedAtUtc')::timestamptz
     or v_measured_at > (v_envelope->>'dispatchMustFinishByUtc')::timestamptz
     or v_measured_at >= (v_envelope->>'validUntilUtc')::timestamptz
     or not exists (select 1 from public.tariff_revisions t
       join public.registry_tariff_charge_rule_sets rules on rules.tariff_revision_id = t.id
       where t.id = v_binding.tariff_revision_id and t.revision_digest = v_tariff_digest
         and t.deployment_revision_id = v_binding.deployment_revision_id
         and t.billing_route_digest = v_envelope->>'billingRouteDigest'
         and t.charge_rules_digest = v_rules_digest and rules.digest = v_rules_digest) then
    raise exception 'EXECUTION_USAGE_COST_ESTIMATE_PINS_INVALID' using errcode = '23514';
  end if;

  select * into v_existing from private.execution_usage_cost_estimates e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  if found then
    if v_existing.estimate_digest <> v_estimate_digest
       or v_existing.estimate_receipt <> p_estimate
       or v_existing.canonical_estimate_body <> p_canonical_estimate_body then
      raise exception 'EXECUTION_USAGE_COST_ESTIMATE_CONFLICT' using errcode = '23514';
    end if;
    return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,
      'estimateDigest',v_estimate_digest,'recordedAtUtc',
      to_char(v_existing.recorded_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'replayed',true);
  end if;

  insert into private.execution_usage_cost_estimates(
    workspace_id,attempt_id,execution_job_id,worker_id,lease_fence,route_binding_id,
    route_binding_digest,node_id,request_proof_digest,cost_envelope_digest,provider_usage_digest,
    tariff_revision_id,tariff_digest,charge_rules_digest,estimate_digest,estimate_receipt,
    canonical_estimate_body,measured_at
  ) values (
    p_workspace_id,p_attempt_id,p_execution_job_id,p_worker,p_lease_fence,v_job.route_binding_id,
    v_binding.binding_digest,v_job.node_id,v_attempt.request_proof_digest,v_cost_envelope_digest,v_usage_digest,
    v_tariff_id,v_tariff_digest,v_rules_digest,v_estimate_digest,p_estimate,p_canonical_estimate_body,v_measured_at
  );

  update private.execution_attempts set settlement_state = 'estimated', updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and settlement_state in ('reserved','pending','estimated');
  if not found then raise exception 'EXECUTION_USAGE_COST_ESTIMATE_STATE_CONFLICT' using errcode = '23514'; end if;
  select coalesce(max(e.event_seq),0) + 1 into v_seq from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(workspace_id,attempt_id,event_seq,event_type,
    dispatch_state,content_state,settlement_state)
  values (p_workspace_id,p_attempt_id,v_seq,'settlement_updated',v_attempt.dispatch_state,
    v_attempt.content_state,'estimated');

  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,
    'estimateDigest',v_estimate_digest,'recordedAtUtc',
    to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'replayed',false);
end
$$;

alter function private.persist_execution_usage_cost_estimate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea)
  owner to noitra_rpc_owner;
revoke all on function private.persist_execution_usage_cost_estimate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.persist_execution_usage_cost_estimate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea)
  to noitra_worker;
reset role;
commit;
