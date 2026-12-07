-- N4-07 bounded, fenced read over the queue created by migration 0033.
-- Authored proposal only; the SQL remains unqualified. Migration 0033 owns
-- routing_jobs, routing_job_events, route_execution_outbox and claim RPC.

-- The queue's original foreign keys establish row existence. These additional
-- composite pins ensure its plan and handoff belong to the same run/lane/generation.
alter table private.route_handoff_outbox
  add constraint route_handoff_outbox_route_job_pin_unique
  unique (workspace_id, outbox_id, run_id, lane_id, stage_generation, decision_id);
alter table private.routing_jobs
  add constraint routing_jobs_plan_pin_fk
  foreign key (workspace_id, run_id, lane_id, stage_generation, plan_decision_id)
  references private.plan_decisions(workspace_id, run_id, lane_id, stage_generation, decision_id)
  on delete restrict,
  add constraint routing_jobs_handoff_pin_fk
  foreign key (workspace_id, plan_outbox_id, run_id, lane_id, stage_generation, plan_decision_id)
  references private.route_handoff_outbox(workspace_id, outbox_id, run_id, lane_id, stage_generation, decision_id)
  on delete restrict,
  add constraint routing_jobs_route_decision_pin_fk
  foreign key (workspace_id, run_id, lane_id, stage_generation, route_decision_id)
  references public.route_decisions(workspace_id, run_id, lane_id, stage_generation, route_decision_id)
  on delete restrict;

-- Persist the per-node ceiling that the binding contract assigns inside each
-- aggregate account/resource/window hold. This table has no authorized writer yet.
do $$ begin
  if exists(select 1 from public.route_bound_node_allocations)
     or exists(select 1 from public.route_hold_allocations) then
    raise exception 'ROUTE_NODE_ALLOCATION_BACKFILL_REQUIRED' using errcode = '55000';
  end if;
end $$;
alter table public.route_bound_node_allocations
  add column upper_units bigint not null check (upper_units > 0);

-- The v1 binding contract pins adapter identity and each node's mandatory gate
-- set. Preserve those values as indexed/inspectable columns and prove they are
-- byte-for-byte represented by the immutable bound_node projection.
do $$ begin
  if exists(select 1 from public.route_bound_nodes) then
    raise exception 'ROUTE_BOUND_NODE_PIN_BACKFILL_REQUIRED' using errcode = '55000';
  end if;
end $$;
alter table public.route_bound_nodes
  add column adapter_revision text not null check (adapter_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  add column required_gate_ids text[] not null
    check (cardinality(required_gate_ids) <= 32 and array_position(required_gate_ids, null) is null),
  add constraint route_bound_nodes_adapter_gate_projection_check check (
    bound_node->>'adapterRevision' is not distinct from adapter_revision
    and bound_node->'requiredGateIds' is not distinct from to_jsonb(required_gate_ids)
  );

create index reservations_budget_account_balance
  on public.reservations(workspace_id, budget_account_id, resource_unit, state);

create function private.validate_route_node_allocation_total()
returns trigger language plpgsql set search_path = '' as $$
declare v_upper bigint; v_node_total numeric;
begin
  select a.upper_units, coalesce(sum(n.upper_units), 0::numeric)
    into v_upper, v_node_total
    from public.route_hold_allocations a
    left join public.route_bound_node_allocations n
      on n.workspace_id = a.workspace_id and n.allocation_id = a.allocation_id
   where a.workspace_id = new.workspace_id and a.allocation_id = new.allocation_id
   group by a.upper_units;
  if not found or v_node_total <> v_upper then
    raise exception 'ROUTE_NODE_ALLOCATION_TOTAL_MISMATCH' using errcode = 'P0001';
  end if;
  return null;
end
$$;
create constraint trigger route_hold_allocation_node_total
  after insert on public.route_hold_allocations
  deferrable initially deferred
  for each row execute function private.validate_route_node_allocation_total();
create constraint trigger route_node_allocation_total
  after insert on public.route_bound_node_allocations
  deferrable initially deferred
  for each row execute function private.validate_route_node_allocation_total();

create function private.validate_route_decision_publication()
returns trigger language plpgsql set search_path = '' as $$
declare v_candidate_digest text; v_candidate_body jsonb; v_candidate_resource_upper_bound jsonb;
begin
  if new.decision_input->>'schemaVersion' is distinct from '1'
     or new.decision_input->>'policyRevisionId' is distinct from new.policy_revision_id::text
     or new.decision_input->>'catalogSnapshotId' is distinct from new.catalog_snapshot_id::text
     or new.decision_input->>'catalogDigest' is distinct from (select c.source_digest
          from public.catalog_snapshots c where c.id = new.catalog_snapshot_id)
     or new.decision_input->>'costModelRevisionId' is distinct from new.cost_model_revision_id::text
     or new.decision_input->>'costModelRevision' is distinct from (select m.revision
          from public.routing_cost_model_revisions m where m.cost_model_revision_id = new.cost_model_revision_id)
     or new.decision_input #>> '{policy,revision}' is distinct from (select p.revision
          from public.policy_revisions p where p.id = new.policy_revision_id) then
    raise exception 'ROUTE_DECISION_SOURCE_PINS_MISMATCH' using errcode = 'P0001';
  end if;

  if not exists (
    select 1
      from public.routing_policy_profiles profile
      join public.policy_revisions policy on policy.id = profile.policy_revision_id
      join public.catalog_snapshots catalog on catalog.id = profile.catalog_snapshot_id
      join public.runs admitted_run on admitted_run.workspace_id = new.workspace_id and admitted_run.id = new.run_id
      join public.quotes admitted_quote on admitted_quote.workspace_id = admitted_run.workspace_id
        and admitted_quote.id = admitted_run.quote_id and admitted_quote.consumed_run_id = admitted_run.id
      join public.routing_cost_model_revisions cost_model
        on cost_model.cost_model_revision_id = profile.cost_model_revision_id
       and cost_model.catalog_snapshot_id = profile.catalog_snapshot_id
       and cost_model.revision = profile.cost_model_revision
     where profile.policy_revision_id = new.policy_revision_id
       and profile.catalog_snapshot_id = new.catalog_snapshot_id
       and profile.cost_model_revision_id = new.cost_model_revision_id
       and profile.cost_model_revision = new.decision_input->>'costModelRevision'
       and profile.route_policy = new.decision_input->'policy'
       and profile.route_policy->>'revision' = policy.revision
       and admitted_quote.pins->>'routingPolicyRevisionId' = profile.policy_revision_id::text
       and admitted_quote.pins->>'catalogSnapshotId' = profile.catalog_snapshot_id::text
       and admitted_quote.pins->>'costModelRevisionId' = profile.cost_model_revision_id::text
       and policy.state = 'approved'
       and catalog.expires_at > clock_timestamp()
       and cost_model.approval_state = 'approved'
  ) then
    raise exception 'ROUTE_DECISION_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if new.decision_kind = 'search' then
    if new.decision_input->>'mode' is distinct from new.mode
       or new.decision_input->>'lane' is distinct from new.lane_kind
       or new.decision_input #>> '{plan,digest}' is distinct from new.plan_digest
       or (case when jsonb_typeof(new.decision_input->'routes') = 'array' then exists (
         select 1 from jsonb_array_elements(new.decision_input->'routes') route(value)
          where route.value->>'costModelRevision' is distinct from new.decision_input->>'costModelRevision'
       ) else true end) then
      raise exception 'ROUTE_DECISION_PLAN_PINS_MISMATCH' using errcode = 'P0001';
    end if;
    select c.candidate_digest, c.candidate_body, c.resource_upper_bound
      into v_candidate_digest, v_candidate_body, v_candidate_resource_upper_bound
      from private.plan_candidates c
     where c.workspace_id = new.workspace_id and c.decision_id = new.plan_decision_id
       and c.candidate_id = new.plan_candidate_id;
    if not found or v_candidate_digest is distinct from new.plan_digest
       or new.decision_input #> '{plan,body}' is distinct from v_candidate_body
       or new.decision_input #> '{plan,resourceUpperBound}' is distinct from v_candidate_resource_upper_bound then
      raise exception 'ROUTE_DECISION_CANDIDATE_MISMATCH' using errcode = 'P0001';
    end if;
  end if;

  if not exists (
    select 1 from private.routing_jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
    join public.run_lanes l on l.workspace_id = j.workspace_id and l.run_id = j.run_id and l.id = j.lane_id
    join public.jobs q on q.workspace_id = j.workspace_id and q.run_id = j.run_id and q.lane_id = j.lane_id
    where j.workspace_id = new.workspace_id and j.run_id = new.run_id and j.lane_id = new.lane_id
      and j.stage_generation = new.stage_generation and j.state = 'leased'
      and j.lease_owner = new.worker_id and j.fence = new.lease_fence
      and j.lease_until >= clock_timestamp()
      and j.plan_decision_id is not distinct from (
        select o.decision_id from private.route_handoff_outbox o
        where o.workspace_id = j.workspace_id and o.outbox_id = j.plan_outbox_id)
      and r.status in ('queued','running') and l.status in ('queued','running')
      and q.state in ('ready','leased') and q.gate_state = 'routing'
  ) then
    raise exception 'ROUTE_DECISION_LEASE_LOST' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger route_decision_publication_guard before insert on public.route_decisions
  for each row execute function private.validate_route_decision_publication();

create function private.validate_route_binding_publication()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_decision public.route_decisions%rowtype;
  v_quality_refs text[];
begin
  select d.* into v_decision
    from public.route_decisions d
   where d.workspace_id = new.workspace_id
     and d.route_decision_id = new.route_decision_id
     and d.run_id = new.run_id and d.lane_id = new.lane_id
     and d.stage_generation = new.stage_generation
   for share;
  if not found or v_decision.decision_kind <> 'search'
     or v_decision.status not in ('selected', 'selected_approximate') then
    raise exception 'ROUTE_BINDING_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if jsonb_typeof(new.binding_body->'nodes') is distinct from 'array'
     or jsonb_typeof(new.binding_body->'qualityEvidenceRefs') is distinct from 'array'
     or jsonb_typeof(v_decision.decision_input->'routes') is distinct from 'array'
     or jsonb_typeof(v_decision.decision_body->'assignments') is distinct from 'array'
     or jsonb_typeof(v_decision.decision_input #> '{plan,body,nodes}') is distinct from 'array' then
    raise exception 'ROUTE_BINDING_PROJECTION_INVALID' using errcode = 'P0001';
  end if;

  if new.binding_body->>'schemaVersion' is distinct from '1'
     or new.binding_body->>'mode' is distinct from v_decision.mode
     or new.binding_body->>'lane' is distinct from v_decision.lane_kind
     or new.binding_body->>'intakeDigest' is distinct from v_decision.decision_input#>>'{plan,body,intakeDigest}'
     or new.binding_body->>'planDigest' is distinct from v_decision.plan_digest
     or new.binding_body->>'catalogDigest' is distinct from v_decision.decision_input->>'catalogDigest'
     or new.binding_body->>'routeDecisionDigest' is distinct from v_decision.route_decision_digest
     or new.binding_body->>'policyRevision' is distinct from v_decision.decision_input#>>'{policy,revision}'
     or new.binding_body->>'costModelRevision' is distinct from v_decision.decision_input->>'costModelRevision'
     or new.binding_body->>'selectionBasis' is distinct from v_decision.selection_basis
     or new.binding_body->>'stageGeneration' is distinct from v_decision.stage_generation::text
     or jsonb_array_length(new.binding_body->'nodes') <> jsonb_array_length(v_decision.decision_body->'assignments') then
    raise exception 'ROUTE_BINDING_DECISION_PINS_MISMATCH' using errcode = 'P0001';
  end if;

  if exists (
       select assignment.value->>'nodeId'
         from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
        group by assignment.value->>'nodeId' having count(*) > 1
     ) or exists (
       select bound.value->>'nodeId'
         from jsonb_array_elements(new.binding_body->'nodes') bound(value)
        group by bound.value->>'nodeId' having count(*) > 1
     ) then
    raise exception 'ROUTE_BINDING_NODE_DUPLICATE' using errcode = 'P0001';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
      left join lateral (
        select route.value
          from jsonb_array_elements(v_decision.decision_input->'routes') route(value)
         where route.value->>'optionId' = assignment.value->>'optionId'
      ) selected_route on true
     where selected_route.value is null
        or assignment.value->>'routeRevision' is distinct from selected_route.value->>'routeRevision'
        or assignment.value->>'deploymentRevision' is distinct from selected_route.value->>'deploymentRevision'
        or not exists (
          select 1 from jsonb_array_elements(new.binding_body->'nodes') bound(value)
           where bound.value->>'nodeId' is not distinct from assignment.value->>'nodeId'
             and bound.value->>'routeOptionId' is not distinct from assignment.value->>'optionId'
             and bound.value->>'routeRevision' is not distinct from selected_route.value->>'routeRevision'
             and bound.value->>'adapterRevision' is not distinct from selected_route.value->>'adapterRevision'
             and bound.value->>'executionKind' is not distinct from selected_route.value->>'executionKind'
             and bound.value->>'deploymentRevisionId' is not distinct from selected_route.value->>'deploymentRevision'
             and exists (
               select 1 from jsonb_array_elements(v_decision.decision_input #> '{plan,body,nodes}') plan_node(value)
                where plan_node.value->>'id' is not distinct from assignment.value->>'nodeId'
                  and bound.value->'requiredGateIds' is not distinct from plan_node.value->'requiredGateIds'
             )
        )
  ) or exists (
    select 1
      from jsonb_array_elements(new.binding_body->'nodes') bound(value)
     where not exists (
       select 1 from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
        where assignment.value->>'nodeId' is not distinct from bound.value->>'nodeId'
     )
  ) then
    raise exception 'ROUTE_BINDING_NODE_SELECTION_MISMATCH' using errcode = 'P0001';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
      join jsonb_array_elements(v_decision.decision_input->'routes') route(value)
        on route.value->>'optionId' = assignment.value->>'optionId'
     where (route.value->>'executionKind' = 'model'
         and coalesce(route.value#>>'{qualification,digest}', '') !~ '^[0-9a-f]{64}$')
        or (route.value->>'executionKind' = 'local'
         and coalesce(route.value#>>'{localProof,digest}', '') !~ '^[0-9a-f]{64}$')
        or route.value->>'executionKind' not in ('model', 'local')
  ) then
    raise exception 'ROUTE_BINDING_QUALITY_PROOF_MISSING' using errcode = 'P0001';
  end if;

  select coalesce(array_agg(distinct evidence.digest order by evidence.digest), '{}')
    into v_quality_refs
    from jsonb_array_elements(v_decision.decision_body->'assignments') assignment(value)
    join jsonb_array_elements(v_decision.decision_input->'routes') route(value)
      on route.value->>'optionId' = assignment.value->>'optionId'
    cross join lateral (
      select case route.value->>'executionKind'
        when 'model' then route.value#>>'{qualification,digest}'
        when 'local' then route.value#>>'{localProof,digest}'
        else null
      end as digest
    ) evidence
   where evidence.digest is not null;
  if new.binding_body->'qualityEvidenceRefs' is distinct from to_jsonb(v_quality_refs) then
    raise exception 'ROUTE_BINDING_QUALITY_EVIDENCE_MISMATCH' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger route_binding_publication_guard before insert on public.route_bindings
  for each row execute function private.validate_route_binding_publication();

create function private.read_route_budget_buckets(p_workspace_id uuid, p_run_id uuid, p_lane_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_invalid boolean;
begin
  if p_workspace_id is null or p_run_id is null or p_lane_id is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  with movement_totals as (
    select r.workspace_id, r.idempotency_key,
      coalesce(sum(m.units) filter (where m.from_bucket = 'free_within_lane'), 0::numeric) as free_out,
      coalesce(sum(m.units) filter (where m.to_bucket = 'free_within_lane'), 0::numeric) as free_in,
      coalesce(sum(m.units) filter (where m.from_bucket = 'allocated_to_nodes'), 0::numeric) as allocated_out,
      coalesce(sum(m.units) filter (where m.to_bucket = 'allocated_to_nodes'), 0::numeric) as allocated_in,
      coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'), 0::numeric) as inflight_out,
      coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'), 0::numeric) as inflight_in,
      coalesce(sum(m.units) filter (where m.from_bucket = 'retained_unknown'), 0::numeric) as unknown_out,
      coalesce(sum(m.units) filter (where m.to_bucket = 'retained_unknown'), 0::numeric) as unknown_in,
      coalesce(sum(m.units) filter (where m.from_bucket = 'consumed_from_hold'), 0::numeric) as consumed_out,
      coalesce(sum(m.units) filter (where m.to_bucket = 'consumed_from_hold'), 0::numeric) as consumed_in,
      coalesce(sum(m.units) filter (where m.from_bucket = 'released_from_hold'), 0::numeric) as released_out,
      coalesce(sum(m.units) filter (where m.to_bucket = 'released_from_hold'), 0::numeric) as released_in
    from public.reservations r
    left join public.route_allocation_movements m
      on m.workspace_id = r.workspace_id and m.reservation_key = r.idempotency_key
      and m.run_id = r.run_id and m.lane_id = r.lane_id
      and m.budget_account_id = r.budget_account_id and m.resource_unit = r.resource_unit
    where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
      and r.state = 'held'
    group by r.workspace_id, r.idempotency_key
  ), balances as (
    select r.idempotency_key, r.reserved_units::numeric as reserved_units,
      r.reserved_units::numeric - m.free_out + m.free_in as free_units,
      m.allocated_in - m.allocated_out as allocated_units,
      m.inflight_in - m.inflight_out as inflight_units,
      m.unknown_in - m.unknown_out as unknown_units,
      m.consumed_in - m.consumed_out as consumed_units,
      m.released_in - m.released_out as released_units
    from public.reservations r
    join movement_totals m on m.workspace_id = r.workspace_id and m.idempotency_key = r.idempotency_key
    where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
      and r.state = 'held'
  )
  select coalesce(bool_or(
      b.free_units < 0 or b.allocated_units < 0 or b.inflight_units < 0
      or b.unknown_units < 0 or b.consumed_units < 0 or b.released_units < 0
      or b.free_units + b.allocated_units + b.inflight_units + b.unknown_units
         + b.consumed_units + b.released_units <> b.reserved_units
    ), false),
    coalesce(jsonb_agg(jsonb_build_object(
      'accountRef', a.payer_ref,
      'budgetAccountId', a.id,
      'budgetAccountRevision', a.revision::text,
      'reservationKey', r.idempotency_key,
      'resource', a.resource_unit,
      'windowRef', replace(a.id::text, '-', ''),
      'available', b.free_units::text
    ) order by a.payer_ref, a.resource_unit, a.id), '[]'::jsonb)
    into v_invalid, v_result
  from public.reservations r
  join balances b on b.idempotency_key = r.idempotency_key
  join public.budget_accounts a on a.workspace_id = r.workspace_id and a.id = r.budget_account_id
    and a.resource_unit = r.resource_unit
  where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
    and r.state = 'held' and a.period_start <= clock_timestamp() and a.period_end > clock_timestamp();

  if v_invalid then raise exception 'ROUTE_HOLD_LEDGER_INVALID' using errcode = 'P0001'; end if;
  if exists (
    with lane_accounts as (
      select distinct r.workspace_id, r.budget_account_id, r.resource_unit
      from public.reservations r
      join public.budget_accounts a on a.workspace_id = r.workspace_id and a.id = r.budget_account_id
        and a.resource_unit = r.resource_unit
      where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
        and r.state = 'held' and a.period_start <= clock_timestamp() and a.period_end > clock_timestamp()
    ), account_totals as (
      select r.workspace_id, r.budget_account_id, r.resource_unit,
        coalesce(sum(r.reserved_units) filter (where r.state = 'held'), 0::numeric) as held_units,
        coalesce(sum(r.settled_units) filter (where r.state in ('settled','overage')), 0::numeric) as spent_units
      from public.reservations r
      join lane_accounts x on x.workspace_id = r.workspace_id
        and x.budget_account_id = r.budget_account_id and x.resource_unit = r.resource_unit
      group by r.workspace_id, r.budget_account_id, r.resource_unit
    )
    select 1 from lane_accounts x
    join public.budget_accounts a on a.workspace_id = x.workspace_id
      and a.id = x.budget_account_id and a.resource_unit = x.resource_unit
    left join account_totals t on t.workspace_id = x.workspace_id
      and t.budget_account_id = x.budget_account_id and t.resource_unit = x.resource_unit
    where a.held_units::numeric <> coalesce(t.held_units, 0::numeric)
       or a.spent_units::numeric <> coalesce(t.spent_units, 0::numeric)
  ) then
    raise exception 'BUDGET_ACCOUNT_LEDGER_MISMATCH' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.reservations r
    join public.budget_accounts a on a.workspace_id = r.workspace_id and a.id = r.budget_account_id
      and a.resource_unit = r.resource_unit
    where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
      and r.state = 'held' and a.period_start <= clock_timestamp() and a.period_end > clock_timestamp()
      and (a.payer_ref !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
        or length(r.idempotency_key) > 180 or r.idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$')
  ) then
    raise exception 'ROUTE_HOLD_REFERENCE_INVALID' using errcode = 'P0001';
  end if;
  return coalesce(v_result, '[]'::jsonb);
end
$$;

-- Resolve the complete immutable routing profile pinned by the admitted quote.
-- A newer registry head must never replace the snapshot the user accepted.
create function private.read_pinned_route_policy_profile(p_quote_pins jsonb)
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
   order by catalog.id
   limit 1;

  if v_result is null then
    raise exception 'ROUTE_ADMITTED_PROFILE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

create function private.read_routing_inputs(
  p_worker uuid, p_workspace_id uuid, p_routing_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.routing_jobs%rowtype; v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null or p_fence is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until < clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'schemaVersion', 1,
    'job', jsonb_build_object('routingJobId', j.routing_job_id, 'runId', j.run_id,
      'laneId', j.lane_id, 'stageGeneration', j.stage_generation, 'fence', j.fence::text,
      'attempt', j.attempts, 'leaseUntil', j.lease_until),
    'run', jsonb_build_object('kind', r.kind, 'status', r.status),
    'lane', jsonb_build_object('kind', l.kind, 'status', l.status),
    'handoff', jsonb_build_object('outboxId', o.outbox_id, 'eventType', o.event_type),
    'planDecision', jsonb_build_object('decisionId', d.decision_id, 'status', d.status,
      'digest', d.decision_digest, 'body', d.decision_body,
      'canonicalBodyBase64', encode(d.canonical_body, 'base64')),
    'inputRefs', jsonb_build_object('intakeDigest', i.intake_digest,
      'assessmentDigest', i.assessment_digest, 'scopeId', i.scope_id,
      'scopeDigest', i.scope_digest, 'packId', i.pack_id, 'packDigest', i.pack_digest,
      'policyRevisionId', i.policy_revision_id, 'policyEpoch', i.policy_epoch,
      'catalogRevisionId', i.catalog_revision_id, 'catalogEpoch', i.catalog_epoch,
      'membershipEpoch', i.membership_epoch),
    'routeProfile', private.read_pinned_route_policy_profile(q.pins),
    'budgetBuckets', private.read_route_budget_buckets(j.workspace_id, j.run_id, j.lane_id),
    'candidates', coalesce((
      select jsonb_agg(jsonb_build_object(
        'candidateId', c.candidate_id, 'ordinal', c.candidate_ordinal,
        'digest', c.candidate_digest, 'body', c.candidate_body,
        'canonicalBodyBase64', encode(c.canonical_body, 'base64'),
        'resourceUpperBound', c.resource_upper_bound,
        'catalogRevisionId', c.catalog_revision_id, 'catalogRevision', c.catalog_revision,
        'recipeRevisionId', c.recipe_revision_id, 'recipeRevision', c.recipe_revision,
        'recipeEpoch', c.recipe_epoch, 'templateRevisionId', c.template_revision_id,
        'templateRevision', c.template_revision, 'templateEpoch', c.template_epoch,
        'nodes', coalesce((select jsonb_agg(jsonb_build_object('nodeId', n.node_id,
          'ordinal', n.node_ordinal, 'kind', n.node_kind, 'recipeStepRef', n.recipe_step_ref,
          'spec', n.node_spec) order by n.node_ordinal)
          from private.plan_node_specs n where n.workspace_id = c.workspace_id and n.candidate_id = c.candidate_id), '[]'::jsonb),
        'finalContracts', coalesce((select jsonb_agg(jsonb_build_object('deliverableId', f.deliverable_id,
          'nodeId', f.node_id, 'port', f.port, 'schemaRevisionId', f.schema_revision_id)
          order by f.deliverable_id, f.node_id, f.port)
          from private.plan_final_contract_refs f where f.workspace_id = c.workspace_id and f.candidate_id = c.candidate_id), '[]'::jsonb),
        'mandatoryGates', coalesce((select jsonb_agg(jsonb_build_object('gateId', g.gate_id,
          'nodeId', g.node_id, 'targetIds', g.target_ids) order by g.gate_id)
          from private.plan_mandatory_gates g where g.workspace_id = c.workspace_id and g.candidate_id = c.candidate_id), '[]'::jsonb)
      ) order by c.candidate_ordinal)
      from private.plan_candidates c where c.workspace_id = j.workspace_id and c.decision_id = d.decision_id
    ), '[]'::jsonb)
  ) into v_result
    from private.routing_jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
    join public.run_lanes l on l.workspace_id = j.workspace_id and l.run_id = j.run_id and l.id = j.lane_id
    join public.quotes q on q.workspace_id = r.workspace_id and q.id = r.quote_id and q.consumed_run_id = r.id
    join private.route_handoff_outbox o on o.workspace_id = j.workspace_id and o.outbox_id = j.plan_outbox_id
      and o.run_id = j.run_id and o.lane_id = j.lane_id and o.stage_generation = j.stage_generation
      and o.decision_id = j.plan_decision_id
    join private.plan_decisions d on d.workspace_id = j.workspace_id and d.decision_id = j.plan_decision_id
      and d.run_id = j.run_id and d.lane_id = j.lane_id and d.stage_generation = j.stage_generation
    join private.plan_input_refs i on i.workspace_id = j.workspace_id and i.decision_id = d.decision_id
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
     and j.state = 'leased' and j.lease_owner = p_worker and j.fence = p_fence
     and j.lease_until >= clock_timestamp()
     and r.status in ('queued','running') and l.status in ('queued','running')
     and d.is_winner and d.status in ('prepared','partial');
  if v_result is null then raise exception 'ROUTE_INPUTS_UNAVAILABLE' using errcode = 'P0001'; end if;
  if octet_length(convert_to(v_result::text, 'UTF8')) > 1048576 then
    raise exception 'ROUTE_INPUTS_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

-- Internal ledger primitive. Callers must hold the routing/execution fence and
-- persist the operation's surrounding command in the same database transaction.
create function private.move_route_allocation_units(
  p_workspace_id uuid,
  p_allocation_id uuid,
  p_idempotency_key text,
  p_from_bucket text,
  p_to_bucket text,
  p_units bigint,
  p_evidence_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_allocation public.route_hold_allocations%rowtype;
  v_reservation public.reservations%rowtype;
  v_existing public.route_allocation_movements%rowtype;
  v_free numeric; v_allocated numeric; v_inflight numeric;
  v_unknown numeric; v_consumed numeric; v_released numeric;
  v_source numeric; v_movement uuid;
begin
  if p_workspace_id is null or p_allocation_id is null
     or p_idempotency_key is null or length(p_idempotency_key) not between 8 and 180
     or p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
     or p_units is null or p_units <= 0
     or p_from_bucket not in ('free_within_lane','allocated_to_nodes','attempt_in_flight','retained_unknown','consumed_from_hold','released_from_hold')
     or p_to_bucket not in ('free_within_lane','allocated_to_nodes','attempt_in_flight','retained_unknown','consumed_from_hold','released_from_hold')
     or p_from_bucket = p_to_bucket
     or (p_evidence_digest is not null and p_evidence_digest !~ '^[0-9a-f]{64}$') then
    raise exception 'INVALID_ROUTE_LEDGER_MOVEMENT' using errcode = 'P0001';
  end if;
  if p_to_bucket = 'released_from_hold' then
    raise exception 'PARENT_RELEASE_REQUIRES_SETTLEMENT_COMMAND' using errcode = 'P0001';
  end if;
  -- Keep the subledger monotonic: only an allocation can enter flight, and
  -- only an in-flight attempt can become consumed or unresolved. Returning
  -- capacity requires explicit evidence that the corresponding work did not
  -- produce a charge. The terminal buckets cannot be reopened by this helper.
  if not (
       (p_from_bucket = 'free_within_lane' and p_to_bucket = 'allocated_to_nodes')
    or (p_from_bucket = 'allocated_to_nodes' and p_to_bucket in ('free_within_lane', 'attempt_in_flight'))
    or (p_from_bucket = 'attempt_in_flight' and p_to_bucket in ('free_within_lane', 'retained_unknown', 'consumed_from_hold'))
    or (p_from_bucket = 'retained_unknown' and p_to_bucket in ('free_within_lane', 'consumed_from_hold'))
  ) then
    raise exception 'ROUTE_LEDGER_TRANSITION_INVALID' using errcode = 'P0001';
  end if;
  if (p_to_bucket in ('attempt_in_flight','retained_unknown','consumed_from_hold','free_within_lane') and p_evidence_digest is null)
     or (p_to_bucket = 'allocated_to_nodes' and p_evidence_digest is not null) then
    raise exception 'ROUTE_LEDGER_EVIDENCE_INVALID' using errcode = 'P0001';
  end if;

  select * into v_existing from public.route_allocation_movements m
   where m.workspace_id = p_workspace_id and m.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.allocation_id = p_allocation_id
       and v_existing.from_bucket = p_from_bucket and v_existing.to_bucket = p_to_bucket
       and v_existing.units = p_units and v_existing.evidence_digest is not distinct from p_evidence_digest then
      return jsonb_build_object('schemaVersion',1,'movementId',v_existing.movement_id,'replayed',true);
    end if;
    raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
  end if;

  -- Lock order: idempotency key, parent reservation, then child allocation.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_workspace_id::text || ':' || p_idempotency_key, 0)
  );
  select * into v_existing from public.route_allocation_movements m
   where m.workspace_id = p_workspace_id and m.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.allocation_id = p_allocation_id
       and v_existing.from_bucket = p_from_bucket and v_existing.to_bucket = p_to_bucket
       and v_existing.units = p_units and v_existing.evidence_digest is not distinct from p_evidence_digest then
      return jsonb_build_object('schemaVersion',1,'movementId',v_existing.movement_id,'replayed',true);
    end if;
    raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
  end if;

  select r.* into v_reservation
    from public.reservations r
    join public.route_hold_allocations a on a.workspace_id = r.workspace_id
      and a.reservation_key = r.idempotency_key and a.run_id = r.run_id and a.lane_id = r.lane_id
      and a.budget_account_id = r.budget_account_id and a.resource_unit = r.resource_unit
   where a.workspace_id = p_workspace_id and a.allocation_id = p_allocation_id
   for update of r;
  if not found or v_reservation.state <> 'held' then
    raise exception 'ROUTE_PARENT_HOLD_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_allocation from public.route_hold_allocations a
   where a.workspace_id = p_workspace_id and a.allocation_id = p_allocation_id
   for update;
  if not found then raise exception 'ROUTE_ALLOCATION_NOT_FOUND' using errcode = 'P0001'; end if;

  -- A concurrent identical call may have committed while this call waited on the hold.
  select * into v_existing from public.route_allocation_movements m
   where m.workspace_id = p_workspace_id and m.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.allocation_id = p_allocation_id
       and v_existing.from_bucket = p_from_bucket and v_existing.to_bucket = p_to_bucket
       and v_existing.units = p_units and v_existing.evidence_digest is not distinct from p_evidence_digest then
      return jsonb_build_object('schemaVersion',1,'movementId',v_existing.movement_id,'replayed',true);
    end if;
    raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
  end if;

  select v_reservation.reserved_units::numeric
       - coalesce(sum(m.units) filter (where m.from_bucket = 'free_within_lane'), 0::numeric)
       + coalesce(sum(m.units) filter (where m.to_bucket = 'free_within_lane'), 0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'allocated_to_nodes'), 0::numeric)
       - coalesce(sum(m.units) filter (where m.from_bucket = 'allocated_to_nodes'), 0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'), 0::numeric)
       - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'), 0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'retained_unknown'), 0::numeric)
       - coalesce(sum(m.units) filter (where m.from_bucket = 'retained_unknown'), 0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'consumed_from_hold'), 0::numeric)
       - coalesce(sum(m.units) filter (where m.from_bucket = 'consumed_from_hold'), 0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'released_from_hold'), 0::numeric)
       - coalesce(sum(m.units) filter (where m.from_bucket = 'released_from_hold'), 0::numeric)
    into v_free, v_allocated, v_inflight, v_unknown, v_consumed, v_released
    from public.route_allocation_movements m
   where m.workspace_id = p_workspace_id and m.reservation_key = v_reservation.idempotency_key
     and m.run_id = v_reservation.run_id and m.lane_id = v_reservation.lane_id
     and m.budget_account_id = v_reservation.budget_account_id and m.resource_unit = v_reservation.resource_unit;
  if v_free < 0 or v_allocated < 0 or v_inflight < 0 or v_unknown < 0 or v_consumed < 0 or v_released < 0
     or v_free + v_allocated + v_inflight + v_unknown + v_consumed + v_released <> v_reservation.reserved_units then
    raise exception 'ROUTE_HOLD_LEDGER_INVALID' using errcode = 'P0001';
  end if;

  if p_from_bucket = 'free_within_lane' then
    v_source := v_free;
  else
    select coalesce(sum(m.units) filter (where m.to_bucket = p_from_bucket), 0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = p_from_bucket), 0::numeric)
      into v_source
      from public.route_allocation_movements m
     where m.workspace_id = p_workspace_id and m.allocation_id = p_allocation_id;
  end if;
  if v_source < p_units then raise exception 'ROUTE_ALLOCATION_OVERDRAWN' using errcode = 'P0001'; end if;

  if p_from_bucket = 'free_within_lane' and p_to_bucket = 'allocated_to_nodes'
     and (p_units <> v_allocation.upper_units or exists (
       select 1 from public.route_allocation_movements m
        where m.workspace_id = p_workspace_id and m.allocation_id = p_allocation_id
          and m.to_bucket = 'allocated_to_nodes')) then
    raise exception 'ROUTE_ALLOCATION_ALREADY_INITIALIZED' using errcode = 'P0001';
  end if;

  insert into public.route_allocation_movements(
    workspace_id, reservation_key, run_id, lane_id, budget_account_id,
    resource_unit, allocation_id, idempotency_key, from_bucket, to_bucket,
    units, evidence_digest
  ) values (
    p_workspace_id, v_reservation.idempotency_key, v_reservation.run_id, v_reservation.lane_id,
    v_reservation.budget_account_id, v_reservation.resource_unit, p_allocation_id,
    p_idempotency_key, p_from_bucket, p_to_bucket, p_units, p_evidence_digest
  ) returning movement_id into v_movement;
  return jsonb_build_object('schemaVersion',1,'movementId',v_movement,'replayed',false);
end
$$;

create function private.reap_expired_routing_jobs(p_limit integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_limit not between 1 and 500 then
    raise exception 'INVALID_REAPER_LIMIT' using errcode = 'P0001';
  end if;

  with expired as materialized (
    select j.workspace_id, j.routing_job_id,
      (r.status in ('queued','running') and l.status in ('queued','running')
        and q.state in ('ready','leased') and q.gate_state = 'routing') as eligible
      from private.routing_jobs j
      join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
      join public.run_lanes l on l.workspace_id = j.workspace_id and l.run_id = j.run_id and l.id = j.lane_id
      join public.jobs q on q.workspace_id = j.workspace_id and q.run_id = j.run_id and q.lane_id = j.lane_id
     where (j.state = 'leased' and j.lease_until <= clock_timestamp())
        or (j.state = 'ready' and not (
          r.status in ('queued','running') and l.status in ('queued','running')
          and q.state in ('ready','leased') and q.gate_state = 'routing'))
     order by j.lease_until, j.created_at, j.routing_job_id
     limit p_limit
     for update of j skip locked
  ), transitioned as (
    update private.routing_jobs j
       set state = case when not e.eligible then 'cancelled'
                        when j.attempts >= 2 then 'failed' else 'ready' end,
           lease_owner = null,
           lease_until = null,
           ready_at = case when e.eligible and j.attempts < 2 then clock_timestamp() else j.ready_at end,
           finished_at = case when not e.eligible or j.attempts >= 2 then clock_timestamp() else null end
      from expired e
     where j.workspace_id = e.workspace_id and j.routing_job_id = e.routing_job_id
    returning j.workspace_id, j.routing_job_id, j.run_id, j.state, j.fence
  ), recorded as (
    insert into private.routing_job_events(
      workspace_id, routing_job_id, run_id, event_type, lease_fence, reason_code
    )
    select t.workspace_id, t.routing_job_id, t.run_id,
      case when t.state = 'failed' then 'failed'
           when t.state = 'cancelled' then 'cancelled' else 'retry_scheduled' end,
      t.fence,
      case when t.state = 'failed' then 'ROUTING_LEASE_EXHAUSTED'
           when t.state = 'cancelled' then 'ROUTING_NO_LONGER_ELIGIBLE' else null end
    from transitioned t
    returning event_id
  )
  select count(*)::integer into v_count from recorded;
  return v_count;
end
$$;

revoke all on function private.read_routing_inputs(uuid, uuid, uuid, bigint) from public, anon, authenticated, noitra_web;
revoke all on function private.read_pinned_route_policy_profile(jsonb) from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.read_route_budget_buckets(uuid, uuid, uuid) from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.reap_expired_routing_jobs(integer) from public, anon, authenticated, noitra_web;
revoke all on function private.move_route_allocation_units(uuid, uuid, text, text, text, bigint, text) from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.validate_route_node_allocation_total() from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.validate_route_decision_publication() from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.validate_route_binding_publication() from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.read_routing_inputs(uuid, uuid, uuid, bigint) owner to noitra_rpc_owner;
alter function private.read_pinned_route_policy_profile(jsonb) owner to noitra_rpc_owner;
alter function private.read_route_budget_buckets(uuid, uuid, uuid) owner to noitra_rpc_owner;
alter function private.reap_expired_routing_jobs(integer) owner to noitra_rpc_owner;
alter function private.move_route_allocation_units(uuid, uuid, text, text, text, bigint, text) owner to noitra_rpc_owner;
alter function private.validate_route_node_allocation_total() owner to noitra_rpc_owner;
alter function private.validate_route_decision_publication() owner to noitra_rpc_owner;
alter function private.validate_route_binding_publication() owner to noitra_rpc_owner;

grant select on private.routing_jobs to noitra_rpc_owner;
grant select on public.reservations, public.budget_accounts, public.route_allocation_movements to noitra_rpc_owner;
grant select on private.route_handoff_outbox, private.plan_decisions, private.plan_input_refs,
  private.plan_candidates, private.plan_node_specs, private.plan_final_contract_refs,
  private.plan_mandatory_gates to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.claim_routing_job(uuid, integer) to noitra_worker;
grant execute on function private.read_routing_inputs(uuid, uuid, uuid, bigint) to noitra_worker;
grant execute on function private.reap_expired_routing_jobs(integer) to noitra_worker;
reset role;
