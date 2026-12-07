-- Persist provider-reported exact cost evidence separately from tariff estimates.
-- This records a bounded receipt; it does not post a charge or settle funds.
begin;

grant select, update on private.execution_node_jobs, private.execution_attempts to noitra_rpc_owner;
grant select, insert on private.execution_attempt_events to noitra_rpc_owner;
grant select on private.execution_attempt_observations, private.calibrated_route_selections_v2 to noitra_rpc_owner;
grant select on public.route_bindings, public.route_bound_nodes, public.route_decisions,
  public.route_binding_invalidation_events, public.route_hold_allocations, public.route_bound_node_allocations,
  public.runs, public.run_lanes, public.jobs, public.workspaces, public.memberships to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.execution_exact_provider_cost_receipts (
  workspace_id uuid not null,
  attempt_id uuid not null,
  execution_job_id uuid not null,
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  route_binding_id uuid not null,
  route_binding_digest text not null check (route_binding_digest ~ '^[0-9a-f]{64}$'),
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  provider_id uuid not null,
  request_proof_digest text not null check (request_proof_digest ~ '^[0-9a-f]{64}$'),
  cost_envelope_digest text not null check (cost_envelope_digest ~ '^[0-9a-f]{64}$'),
  cost_observation_digest text not null check (cost_observation_digest ~ '^[0-9a-f]{64}$'),
  cost_observation_sequence integer not null check (cost_observation_sequence > 0),
  receipt_digest text not null check (receipt_digest ~ '^[0-9a-f]{64}$'),
  receipt jsonb not null check (jsonb_typeof(receipt) = 'object'
    and octet_length(convert_to(receipt::text,'UTF8')) <= 16384),
  canonical_receipt_body bytea not null check (octet_length(canonical_receipt_body) between 1 and 16384),
  provider_cost_usd_ticks numeric(32,0) not null check (provider_cost_usd_ticks >= 0),
  reservation_upper_usd_micros numeric(24,0) not null check (reservation_upper_usd_micros >= 0),
  measured_at timestamptz not null,
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,attempt_id),
  foreign key (workspace_id,attempt_id)
    references private.execution_attempts(workspace_id,attempt_id) on delete restrict,
  check (receipt->>'schemaVersion' = '1'
    and receipt->>'status' = 'exact_provider_reported_cost_within_reservation'
    and receipt->>'assurance' = 'provider_reported_usd_ticks_checked_against_pinned_usd_micros_reservation'
    and receipt->>'providerId' = provider_id::text
    and receipt->>'attemptId' = attempt_id::text
    and receipt->>'requestProofDigest' = request_proof_digest
    and receipt->>'routeBindingDigest' = route_binding_digest
    and receipt->>'costEnvelopeDigest' = cost_envelope_digest
    and receipt->>'costObservationDigest' = cost_observation_digest
    and receipt->>'costObservationSequence' = cost_observation_sequence::text
    and receipt->>'digest' = receipt_digest
    and receipt->>'providerCostUsdTicks' = provider_cost_usd_ticks::text
    and receipt->>'reservationUpperUsdMicros' = reservation_upper_usd_micros::text
    and (receipt->>'measuredAtUtc')::timestamptz = measured_at
    and encode(extensions.digest(canonical_receipt_body,'sha256'),'hex') = receipt_digest
    and convert_from(canonical_receipt_body,'UTF8')::jsonb = receipt - 'digest'
    and provider_cost_usd_ticks <= reservation_upper_usd_micros * 10000)
);
create trigger execution_exact_provider_cost_receipts_append_only
  before update or delete on private.execution_exact_provider_cost_receipts
  for each row execute function private.reject_append_only_change();
alter table private.execution_exact_provider_cost_receipts enable row level security;
revoke all on private.execution_exact_provider_cost_receipts
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert on private.execution_exact_provider_cost_receipts to noitra_rpc_owner;

create function private.persist_execution_exact_provider_cost_receipt_v1(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_lease_fence bigint,p_attempt_id uuid,
  p_receipt jsonb,p_canonical_receipt_body bytea,p_cost_envelope jsonb,p_canonical_cost_envelope_body bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_envelope jsonb;
  v_usage_observation jsonb;
  v_cost_component jsonb;
  v_terminal jsonb;
  v_reservation numeric;
  v_measured_at timestamptz;
  v_cost_observation_count integer;
  v_existing private.execution_exact_provider_cost_receipts%rowtype;
  v_receipt_digest text;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or jsonb_typeof(p_receipt) is distinct from 'object'
     or p_receipt ?& array['schemaVersion','status','assurance','providerId','attemptId','requestProofDigest',
       'routeBindingDigest','costEnvelopeDigest','costObservationDigest','costObservationSequence','measuredAtUtc',
       'providerCostUsdTicks','reservationUpperUsdMicros','reservationUpperUsdTicks','digest'] is not true
     or p_receipt - array['schemaVersion','status','assurance','providerId','attemptId','requestProofDigest',
       'routeBindingDigest','costEnvelopeDigest','costObservationDigest','costObservationSequence','measuredAtUtc',
       'providerCostUsdTicks','reservationUpperUsdMicros','reservationUpperUsdTicks','digest']::text[] <> '{}'::jsonb
     or octet_length(p_canonical_receipt_body) not between 1 and 16384
     or jsonb_typeof(p_cost_envelope) is distinct from 'object'
     or octet_length(p_canonical_cost_envelope_body) not between 1 and 131072
     or p_receipt->>'schemaVersion' is distinct from '1'
     or p_receipt->>'status' is distinct from 'exact_provider_reported_cost_within_reservation'
     or p_receipt->>'assurance' is distinct from 'provider_reported_usd_ticks_checked_against_pinned_usd_micros_reservation'
     or p_receipt->>'attemptId' is distinct from p_attempt_id::text
     or coalesce(p_receipt->>'providerId','') !~ '^[0-9a-f-]{36}$'
     or coalesce(p_receipt->>'requestProofDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(p_receipt->>'routeBindingDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(p_receipt->>'costEnvelopeDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(p_receipt->>'costObservationDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(p_receipt->>'costObservationSequence','') !~ '^[1-9][0-9]{0,9}$'
     or coalesce(p_receipt->>'providerCostUsdTicks','') !~ '^(0|[1-9][0-9]{0,31})$'
     or coalesce(p_receipt->>'reservationUpperUsdMicros','') !~ '^(0|[1-9][0-9]{0,23})$'
     or p_receipt->>'reservationUpperUsdTicks' is distinct from ((p_receipt->>'reservationUpperUsdMicros')::numeric * 10000)::text
     or coalesce(p_receipt->>'digest','') !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(p_canonical_receipt_body,'sha256'),'hex') <> p_receipt->>'digest'
     or convert_from(p_canonical_receipt_body,'UTF8')::jsonb <> p_receipt - 'digest'
     or coalesce(p_cost_envelope->>'digest','') <> p_receipt->>'costEnvelopeDigest'
     or encode(extensions.digest(p_canonical_cost_envelope_body,'sha256'),'hex') <> p_receipt->>'costEnvelopeDigest'
     or convert_from(p_canonical_cost_envelope_body,'UTF8')::jsonb <> p_cost_envelope - 'digest' then
    raise exception 'INVALID_EXECUTION_EXACT_PROVIDER_COST_RECEIPT' using errcode = '23514';
  end if;

  v_measured_at := (p_receipt->>'measuredAtUtc')::timestamptz;
  v_receipt_digest := p_receipt->>'digest';
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now
     or v_job.route_binding_id is null then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_attempt from private.execution_attempts a
   where a.workspace_id=p_workspace_id and a.attempt_id=p_attempt_id for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id or v_attempt.stage_generation <> v_job.stage_generation
     or v_attempt.node_id <> v_job.node_id or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'finished' or v_attempt.finished_at is null or v_attempt.finished_at < v_measured_at
     or v_attempt.settlement_state in ('settled','adjusted')
     or v_attempt.request_proof_digest <> p_receipt->>'requestProofDigest'
     or v_attempt.request_proof_body->>'attemptId' <> p_attempt_id::text
     or v_attempt.request_proof_body->>'providerId' <> p_receipt->>'providerId'
     or v_attempt.request_proof_body->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
     or v_attempt.route_binding_digest <> p_receipt->>'routeBindingDigest'
     or v_attempt.request_proof_body->>'deadlineUtc' is null
     or v_measured_at > (v_attempt.request_proof_body->>'deadlineUtc')::timestamptz
     or p_cost_envelope->>'dispatchMustFinishByUtc' is distinct from v_attempt.request_proof_body->>'deadlineUtc' then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_ATTEMPT_MISMATCH' using errcode = 'P0001';
  end if;

  if not exists (select 1 from public.runs r
      join public.run_lanes l on l.workspace_id=r.workspace_id and l.run_id=r.id
      join public.jobs q on q.workspace_id=l.workspace_id and q.run_id=l.run_id and q.lane_id=l.id
      join public.workspaces w on w.id=r.workspace_id and w.state='active'
      join public.memberships m on m.workspace_id=r.workspace_id and m.user_id=r.user_id and m.state='active'
      where r.workspace_id=p_workspace_id and r.id=v_job.run_id and r.status in ('queued','running')
        and l.id=v_job.lane_id and l.status in ('queued','running') and q.state='ready' and q.gate_state='execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id=p_workspace_id and x.route_binding_id=v_job.route_binding_id
         and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id and x.stage_generation=v_job.stage_generation) then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_binding from public.route_bindings b
   where b.workspace_id=p_workspace_id and b.route_binding_id=v_job.route_binding_id
     and b.run_id=v_job.run_id and b.lane_id=v_job.lane_id and b.stage_generation=v_job.stage_generation for share;
  select * into v_decision from public.route_decisions d
   where d.workspace_id=p_workspace_id and d.route_decision_id=v_binding.route_decision_id
     and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id and d.stage_generation=v_job.stage_generation for share;
  select * into v_node from public.route_bound_nodes n
   where n.workspace_id=p_workspace_id and n.route_binding_id=v_job.route_binding_id and n.node_id=v_job.node_id for share;
  if not found or v_binding.binding_digest <> p_receipt->>'routeBindingDigest'
     or v_node.adapter_revision <> 'noitra.xai.responses-sse.v1'
     or v_node.deployment_revision_id <> (v_attempt.request_proof_body->>'deploymentRevisionId')::uuid then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_ROUTE_MISMATCH' using errcode = 'P0001';
  end if;

  if v_decision.decision_kind = 'search' then
    select e.value into v_envelope from private.calibrated_route_selections_v2 s
      cross join lateral jsonb_array_elements(s.calibrated_search_input->'costEnvelopes') e(value)
     where s.workspace_id=p_workspace_id and s.route_decision_id=v_decision.route_decision_id
       and s.route_binding_id=v_job.route_binding_id and e.value->>'digest'=p_receipt->>'costEnvelopeDigest'
       and e.value->>'nodeId'=v_job.node_id and e.value->>'routeBindingDigest'=v_binding.binding_digest
       and p_receipt->>'costEnvelopeDigest'=any(s.cost_envelope_digests);
    if not found or p_cost_envelope->>'schemaVersion' is distinct from '2'
       or p_cost_envelope->>'adapterRevision' is distinct from v_node.adapter_revision
       or p_cost_envelope->>'deploymentRevisionId' is distinct from v_node.deployment_revision_id::text
       or (select coalesce(sum((c.value->>'upperMicrosPerDispatch')::numeric),0)
             from jsonb_array_elements(p_cost_envelope->'components') c(value)
            where c.value->>'treatment'='independently_charged') <> (p_receipt->>'reservationUpperUsdMicros')::numeric
       or p_cost_envelope->>'upperBoundUsdMicros' is null
       or (p_receipt->>'reservationUpperUsdMicros')::numeric > (p_cost_envelope->>'upperBoundUsdMicros')::numeric then
      raise exception 'EXECUTION_EXACT_PROVIDER_COST_ENVELOPE_MISMATCH' using errcode = '23514';
    end if;
  elsif v_decision.decision_kind = 'baseline' then
    if p_cost_envelope->>'schemaVersion' is distinct from '1'
       or p_cost_envelope->>'assurance' is distinct from 'published_tariff_estimate_not_provider_invoice_cap'
       or p_cost_envelope->>'effectiveRouteBindingDigest' is distinct from v_binding.binding_digest
       or p_cost_envelope->>'adapterRevision' is distinct from v_node.adapter_revision
       or p_cost_envelope->>'deploymentRevisionId' is distinct from v_node.deployment_revision_id::text
       or p_cost_envelope->>'estimatedProviderCostUsdMicros' is distinct from p_receipt->>'reservationUpperUsdMicros'
       or v_decision.decision_input->>'routeCostEnvelopeDigest' is distinct from p_receipt->>'costEnvelopeDigest'
       or v_decision.baseline_contract_digest is null then
      raise exception 'EXECUTION_EXACT_PROVIDER_COST_BASELINE_MISMATCH' using errcode = '23514';
    end if;
  else
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_DECISION_KIND_INVALID' using errcode = '23514';
  end if;

  select count(*)::integer into v_cost_observation_count
    from private.execution_attempt_observations o
    cross join lateral jsonb_array_elements(o.metadata#>'{frame,categories}') c(value)
   where o.workspace_id=p_workspace_id and o.attempt_id=p_attempt_id and o.frame_kind='usage'
     and o.observation_seq=(p_receipt->>'costObservationSequence')::integer
     and o.metadata_digest=p_receipt->>'costObservationDigest'
     and c.value->>'unit'='usd_tick' and c.value->>'canonicalCategory'='provider_cost_usd_ticks'
     and c.value->>'scope'='request';
  if v_cost_observation_count <> 1 then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_OBSERVATION_MISMATCH' using errcode = '23514';
  end if;
  select o.metadata,c.value into v_usage_observation,v_cost_component
    from private.execution_attempt_observations o
    cross join lateral jsonb_array_elements(o.metadata#>'{frame,categories}') c(value)
   where o.workspace_id=p_workspace_id and o.attempt_id=p_attempt_id and o.frame_kind='usage'
     and o.observation_seq=(p_receipt->>'costObservationSequence')::integer
     and o.metadata_digest=p_receipt->>'costObservationDigest'
     and c.value->>'unit'='usd_tick' and c.value->>'canonicalCategory'='provider_cost_usd_ticks'
     and c.value->>'scope'='request';
  if not found or v_usage_observation->>'attemptId' <> p_attempt_id::text
     or v_usage_observation->>'digest' <> p_receipt->>'costObservationDigest'
     or v_usage_observation#>>'{frame,aggregation}' <> 'final'
     or v_cost_component->>'amount' <> p_receipt->>'providerCostUsdTicks'
     or v_cost_component->>'sequence' <> p_receipt->>'costObservationSequence'
     or v_cost_component->>'observationKey' is null
     or v_usage_observation->>'observedAtUtc' is null then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_OBSERVATION_MISMATCH' using errcode = '23514';
  end if;
  select o.metadata into v_terminal from private.execution_attempt_observations o
   where o.workspace_id=p_workspace_id and o.attempt_id=p_attempt_id and o.frame_kind='terminal'
   order by o.observation_seq desc limit 1;
  if not found or (v_terminal->>'observedAtUtc')::timestamptz <> v_measured_at
     or v_measured_at < (p_cost_envelope->>'evaluatedAtUtc')::timestamptz
     or v_measured_at > (p_cost_envelope->>'dispatchMustFinishByUtc')::timestamptz
     or v_measured_at >= (p_cost_envelope->>'validUntilUtc')::timestamptz then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_TIME_MISMATCH' using errcode = '23514';
  end if;
  if (p_receipt->>'providerCostUsdTicks')::numeric > (p_receipt->>'reservationUpperUsdMicros')::numeric*10000 then
    raise exception 'EXECUTION_EXACT_PROVIDER_COST_EXCEEDS_RESERVATION' using errcode = '23514';
  end if;

  select * into v_existing from private.execution_exact_provider_cost_receipts r
   where r.workspace_id=p_workspace_id and r.attempt_id=p_attempt_id;
  if found then
    if v_existing.receipt_digest <> v_receipt_digest or v_existing.receipt <> p_receipt
       or v_existing.canonical_receipt_body <> p_canonical_receipt_body then
      raise exception 'EXECUTION_EXACT_PROVIDER_COST_CONFLICT' using errcode = '23514';
    end if;
    return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'receiptDigest',v_receipt_digest,
      'recordedAtUtc',to_char(v_existing.recorded_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'replayed',true);
  end if;
  insert into private.execution_exact_provider_cost_receipts(
    workspace_id,attempt_id,execution_job_id,worker_id,lease_fence,route_binding_id,route_binding_digest,
    node_id,provider_id,request_proof_digest,cost_envelope_digest,cost_observation_digest,
    cost_observation_sequence,receipt_digest,receipt,canonical_receipt_body,provider_cost_usd_ticks,
    reservation_upper_usd_micros,measured_at)
  values (p_workspace_id,p_attempt_id,p_execution_job_id,p_worker,p_lease_fence,v_job.route_binding_id,
    v_binding.binding_digest,v_job.node_id,(p_receipt->>'providerId')::uuid,p_receipt->>'requestProofDigest',
    p_receipt->>'costEnvelopeDigest',p_receipt->>'costObservationDigest',(p_receipt->>'costObservationSequence')::integer,
    v_receipt_digest,p_receipt,p_canonical_receipt_body,(p_receipt->>'providerCostUsdTicks')::numeric,
    (p_receipt->>'reservationUpperUsdMicros')::numeric,v_measured_at);
  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,'receiptDigest',v_receipt_digest,
    'recordedAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'replayed',false);
end
$$;

alter function private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)
  owner to noitra_rpc_owner;
revoke all on function private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)
  to noitra_worker;
reset role;
commit;
