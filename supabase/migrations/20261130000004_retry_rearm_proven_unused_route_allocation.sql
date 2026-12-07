-- A retry after persisted known-not-sent evidence may re-arm the same full
-- child allocation. Partial, consumed, in-flight, or unknown allocations never
-- qualify for re-arm. The re-arm and next in-flight movement are atomic.
begin;

set local role noitra_rpc_owner;

create or replace function private.move_route_allocation_units(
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
  v_child_allocated numeric; v_child_inflight numeric;
  v_child_unknown numeric; v_child_consumed numeric; v_child_released numeric;
  v_rearm_key text;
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
    if v_existing.allocation_id = p_allocation_id and v_existing.from_bucket = p_from_bucket
       and v_existing.to_bucket = p_to_bucket and v_existing.units = p_units
       and v_existing.evidence_digest is not distinct from p_evidence_digest then
      return jsonb_build_object('schemaVersion',1,'movementId',v_existing.movement_id,'replayed',true);
    end if;
    raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_workspace_id::text || ':' || p_idempotency_key, 0)
  );
  select * into v_existing from public.route_allocation_movements m
   where m.workspace_id = p_workspace_id and m.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.allocation_id = p_allocation_id and v_existing.from_bucket = p_from_bucket
       and v_existing.to_bucket = p_to_bucket and v_existing.units = p_units
       and v_existing.evidence_digest is not distinct from p_evidence_digest then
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

  if p_from_bucket = 'allocated_to_nodes' and p_to_bucket = 'attempt_in_flight'
     and v_source < p_units then
    if p_units <> v_allocation.upper_units or v_free < p_units then
      raise exception 'ROUTE_ALLOCATION_REARM_UNAVAILABLE' using errcode = 'P0001';
    end if;
    select coalesce(sum(m.units) filter (where m.to_bucket = 'allocated_to_nodes'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'allocated_to_nodes'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'retained_unknown'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'retained_unknown'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'consumed_from_hold'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'consumed_from_hold'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'released_from_hold'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'released_from_hold'),0::numeric)
      into v_child_allocated, v_child_inflight, v_child_unknown, v_child_consumed, v_child_released
      from public.route_allocation_movements m
     where m.workspace_id = p_workspace_id and m.allocation_id = p_allocation_id;
    if v_child_allocated <> 0
       or v_child_inflight <> 0 or v_child_unknown <> 0 or v_child_consumed <> 0 or v_child_released <> 0 then
      raise exception 'ROUTE_ALLOCATION_REARM_EVIDENCE_INVALID' using errcode = '23514';
    end if;
    if not exists (
      select 1 from public.route_allocation_movements m
       where m.workspace_id = p_workspace_id and m.allocation_id = p_allocation_id
         and m.from_bucket = 'attempt_in_flight' and m.to_bucket = 'free_within_lane'
         and m.units = v_allocation.upper_units and m.evidence_digest is not null
    ) then
      raise exception 'ROUTE_ALLOCATION_REARM_EVIDENCE_INVALID' using errcode = '23514';
    end if;
    v_rearm_key := 'retry-rearm:' || encode(extensions.digest(convert_to(p_idempotency_key,'UTF8'),'sha256'),'hex');
    select * into v_existing from public.route_allocation_movements m
     where m.workspace_id = p_workspace_id and m.idempotency_key = v_rearm_key;
    if found then raise exception 'ROUTE_ALLOCATION_REARM_REPLAY_CONFLICT' using errcode = '23514'; end if;
    insert into public.route_allocation_movements(
      workspace_id,reservation_key,run_id,lane_id,budget_account_id,resource_unit,
      allocation_id,idempotency_key,from_bucket,to_bucket,units,evidence_digest
    ) values (
      p_workspace_id,v_reservation.idempotency_key,v_reservation.run_id,v_reservation.lane_id,
      v_reservation.budget_account_id,v_reservation.resource_unit,p_allocation_id,v_rearm_key,
      'free_within_lane','allocated_to_nodes',p_units,null
    );
    v_source := p_units;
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

reset role;
commit;
