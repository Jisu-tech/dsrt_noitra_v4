-- Read published BYOK tariff/economics for Work or War Soul Raw under its live routing lease.
begin;
set local role noitra_rpc_owner;
create or replace function private.read_work_byok_baseline_economics_source_v1(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_lease_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_job private.routing_jobs%rowtype;
  v_run public.runs%rowtype;
  v_tariff_id uuid;
  v_tariff jsonb;
  v_rules jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 then
    raise exception 'INVALID_WORK_BYOK_BASELINE_ECONOMICS_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_lease_fence or v_job.lease_until <= v_now
     or v_job.plan_outbox_id is not null or v_job.plan_decision_id is not null then
    raise exception 'WORK_BYOK_BASELINE_ECONOMICS_LEASE_LOST' using errcode = 'P0001';
  end if;

  select r.* into v_run from public.runs r
   join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
   join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
   join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
   join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
   where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.kind in ('work','war_soul')
     and r.status in ('queued','running') and r.manifest->>'profile' = 'live'
     and r.manifest->>'billingMode' = 'provider_direct_byok'
     and r.manifest#>>'{routeSelection,kind}' = 'byok_model'
     and l.id = v_job.lane_id and l.kind = 'raw' and l.status in ('queued','running')
     and q.kind = 'raw' and q.state = 'ready' and q.gate_state = 'routing'
     and m.role in ('owner','admin','member')
   for share of r,l,q,w,m;
  if not found or exists (
    select 1 from public.route_binding_invalidation_events x
     where x.workspace_id = p_workspace_id and x.run_id = v_run.id
       and x.lane_id = v_job.lane_id and x.stage_generation = v_job.stage_generation
  ) then
    raise exception 'WORK_BYOK_BASELINE_ECONOMICS_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select (q.pins#>>'{routeAdmissionPins,baseline,tariffRevisionId}')::uuid
    into v_tariff_id from public.quotes q
   where q.workspace_id = p_workspace_id and q.id = v_run.quote_id
     and q.user_id = v_run.user_id and q.consumed_run_id = v_run.id
     and ((v_run.kind='work' and q.pins#>>'{routeAdmissionPins,workRouteSelection,kind}'='byok_model')
       or (v_run.kind='war_soul' and q.pins#>>'{routeAdmissionPins,mode}'='war_soul'
         and q.pins#>>'{routeAdmissionPins,baseline,credentialHandleId}'=v_run.manifest#>>'{routeAdmissionPins,baseline,credentialHandleId}'
         and q.pins#>>'{routeAdmissionPins,baseline,credentialEpoch}'=v_run.manifest#>>'{routeAdmissionPins,baseline,credentialEpoch}'))
     and q.pins->'routeAdmissionPins' = v_run.manifest->'routeAdmissionPins';
  if v_tariff_id is null then
    raise exception 'WORK_BYOK_BASELINE_ECONOMICS_QUOTE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'schemaVersion',1,'id',t.id,'deploymentRevisionId',t.deployment_revision_id,
    'billingRouteDigest',t.billing_route_digest,'regionScope',t.region_scope,
    'sku',t.sku,'accountCohort',t.account_cohort,'state',t.tariff_state,'certainty',t.certainty,
    'rates',coalesce((select jsonb_agg(jsonb_build_object(
      'sku',t.sku,'usageUnit',rate.usage_unit,'currency',rate.currency,
      'lowerMicrosNumerator',rate.lower_micros_numerator::text,
      'upperMicrosNumerator',rate.upper_micros_numerator::text,
      'unitDenominator',rate.unit_denominator::text,
      'evidenceObservationId',rate.evidence_observation_id) order by rate.line_key)
      from public.registry_tariff_rate_lines rate where rate.tariff_revision_id=t.id),'[]'::jsonb),
    'effectiveTime',case t.effective_time_precision
      when 'instant' then jsonb_build_object('precision','instant','fromUtc',t.effective_from,'toUtc',t.effective_to)
      when 'day' then jsonb_build_object('precision','day','fromDate',t.effective_from_date,'toDate',t.effective_to_date)
      else jsonb_build_object('precision','unknown','sourceText',t.effective_time_source_text) end,
    'observedAtUtc',t.observed_at,'validUntilUtc',t.expires_at,
    'sourceObservationIds',coalesce((select jsonb_agg(o.observation_id order by o.observation_id)
      from public.registry_tariff_observations o where o.tariff_revision_id=t.id),'[]'::jsonb),
    'chargeRulesDigest',t.charge_rules_digest,'digest',t.revision_digest)
    into v_tariff from public.tariff_revisions t
   where t.id=v_tariff_id and t.tariff_state in ('active','sunset_scheduled')
     and t.certainty in ('known','bounded') and t.expires_at>v_now;
  if v_tariff is null then
    raise exception 'WORK_BYOK_BASELINE_TARIFF_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select rules.rules_body || jsonb_build_object('digest',rules.digest)
    into v_rules from public.registry_tariff_charge_rule_sets rules
   where rules.tariff_revision_id=v_tariff_id
     and rules.digest=v_tariff->>'chargeRulesDigest';
  if v_rules is null then
    raise exception 'WORK_BYOK_BASELINE_TARIFF_RULES_UNAVAILABLE' using errcode = 'P0001';
  end if;

  return jsonb_build_object('schemaVersion',1,'workerId',p_worker,
    'workspaceId',p_workspace_id,'routingJobId',p_routing_job_id,
    'leaseFence',p_lease_fence::text,'runId',v_run.id,'quoteId',v_run.quote_id,
    'tariffRevision',v_tariff,'chargeRules',v_rules,'capturedAtUtc',v_now);
end
$$;
alter function private.read_work_byok_baseline_economics_source_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.read_work_byok_baseline_economics_source_v1(uuid,uuid,uuid,bigint) from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_work_byok_baseline_economics_source_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;