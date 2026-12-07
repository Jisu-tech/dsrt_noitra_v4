-- Read the immutable tariff and charge rules pinned by one finished model
-- attempt's calibrated route envelope. Pricing evidence does not settle charges.
begin;

grant select on private.execution_node_jobs, private.execution_attempts,
  private.calibrated_route_selections_v2 to noitra_rpc_owner;
grant select on public.route_bindings, public.route_bound_nodes, public.route_decisions,
  public.route_binding_invalidation_events, public.tariff_revisions,
  public.registry_tariff_rate_lines, public.registry_tariff_observations,
  public.registry_tariff_charge_rule_sets, public.runs, public.run_lanes,
  public.jobs, public.workspaces, public.memberships to noitra_rpc_owner;

set local role noitra_rpc_owner;

create function private.read_execution_tariff_source_v2(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_cost_envelope_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_binding record;
  v_envelope jsonb;
  v_tariff jsonb;
  v_charge_rules jsonb;
  v_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_cost_envelope_digest is null or p_cost_envelope_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_EXECUTION_TARIFF_SOURCE_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for share;
  if not found then
    raise exception 'EXECUTION_TARIFF_SOURCE_LEASE_LOST' using errcode = 'P0001';
  end if;
  v_now := clock_timestamp();
  if v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= v_now then
    raise exception 'EXECUTION_TARIFF_SOURCE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for share;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state <> 'finished' or v_attempt.finished_at is null then
    raise exception 'EXECUTION_TARIFF_SOURCE_ATTEMPT_UNAVAILABLE' using errcode = 'P0001';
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
    raise exception 'EXECUTION_TARIFF_SOURCE_AUTHORITY_REVOKED' using errcode = 'P0001';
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
     and n.execution_kind = 'model' and n.deployment_revision_id = (v_attempt.request_proof_body->>'deploymentRevisionId')::uuid
   for share of b, n, d, selection;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_binding.deployment_revision_id <> (v_attempt.request_proof_body->>'deploymentRevisionId')::uuid
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_binding.binding_digest then
    raise exception 'EXECUTION_TARIFF_SOURCE_ROUTE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select item.value into v_envelope
    from jsonb_array_elements(v_binding.calibrated_search_input->'costEnvelopes') item(value)
   where item.value->>'digest' = p_cost_envelope_digest
     and item.value->>'nodeId' = v_job.node_id
     and item.value->>'routeBindingDigest' = v_binding.binding_digest
     and item.value->>'deploymentRevisionId' = v_binding.deployment_revision_id::text
     and item.value->>'tariffRevisionId' = v_binding.tariff_revision_id::text;
  if not found or v_envelope->>'schemaVersion' <> '2'
     or v_envelope->>'assurance' <> 'conservative_tariff_bound_from_empirical_fit'
     or v_envelope->>'currency' <> 'USD'
     or v_envelope->>'chargeRulesDigest' is null
     or v_envelope->>'tariffDigest' is null
     or v_envelope->>'billingRouteDigest' is null then
    raise exception 'EXECUTION_TARIFF_SOURCE_ENVELOPE_MISMATCH' using errcode = '23514';
  end if;

  select jsonb_build_object(
    'schemaVersion', 1, 'id', t.id, 'deploymentRevisionId', t.deployment_revision_id,
    'billingRouteDigest', t.billing_route_digest, 'regionScope', t.region_scope,
    'sku', t.sku, 'accountCohort', t.account_cohort,
    'state', t.tariff_state, 'certainty', t.certainty,
    'rates', coalesce((
      select jsonb_agg(jsonb_build_object(
        'sku', t.sku, 'usageUnit', rate.usage_unit, 'currency', rate.currency,
        'lowerMicrosNumerator', rate.lower_micros_numerator::text,
        'upperMicrosNumerator', rate.upper_micros_numerator::text,
        'unitDenominator', rate.unit_denominator::text,
        'evidenceObservationId', rate.evidence_observation_id
      ) order by rate.line_key)
      from public.registry_tariff_rate_lines rate where rate.tariff_revision_id = t.id
    ), '[]'::jsonb),
    'effectiveTime', case t.effective_time_precision
      when 'instant' then jsonb_build_object('precision','instant','fromUtc',t.effective_from,'toUtc',t.effective_to)
      when 'day' then jsonb_build_object('precision','day','fromDate',t.effective_from_date,'toDate',t.effective_to_date)
      else jsonb_build_object('precision','unknown','sourceText',t.effective_time_source_text) end,
    'observedAtUtc', t.observed_at, 'validUntilUtc', t.expires_at,
    'sourceObservationIds', coalesce((
      select jsonb_agg(observation_id order by observation_id)
        from public.registry_tariff_observations where tariff_revision_id = t.id
    ), '[]'::jsonb),
    'chargeRulesDigest', t.charge_rules_digest, 'digest', t.revision_digest
  ) into v_tariff
    from public.tariff_revisions t
   where t.id = v_binding.tariff_revision_id
     and t.deployment_revision_id = v_binding.deployment_revision_id
     and t.revision_digest = v_envelope->>'tariffDigest'
     and t.billing_route_digest = v_envelope->>'billingRouteDigest'
     and t.charge_rules_digest = v_envelope->>'chargeRulesDigest';
  if v_tariff is null then
    raise exception 'EXECUTION_TARIFF_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select rules.rules_body || jsonb_build_object('digest', rules.digest) into v_charge_rules
    from public.registry_tariff_charge_rule_sets rules
   where rules.tariff_revision_id = v_binding.tariff_revision_id
     and rules.digest = v_envelope->>'chargeRulesDigest';
  if v_charge_rules is null then
    raise exception 'EXECUTION_TARIFF_RULES_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'schemaVersion',1,'workerId',p_worker,'workspaceId',p_workspace_id,
    'executionJobId',p_execution_job_id,'leaseFence',p_lease_fence::text,
    'attemptId',p_attempt_id,'routeBindingId',v_binding.route_binding_id,
    'routeBindingDigest',v_binding.binding_digest,'nodeId',v_job.node_id,
    'deploymentRevisionId',v_binding.deployment_revision_id,
    'costEnvelopeDigest',p_cost_envelope_digest,'tariffRevision',v_tariff,
    'chargeRules',v_charge_rules,'capturedAtUtc',v_now
  );
end
$$;

alter function private.read_execution_tariff_source_v2(uuid,uuid,uuid,bigint,uuid,text) owner to noitra_rpc_owner;
revoke all on function private.read_execution_tariff_source_v2(uuid,uuid,uuid,bigint,uuid,text)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_execution_tariff_source_v2(uuid,uuid,uuid,bigint,uuid,text)
  to noitra_worker;

reset role;
commit;
