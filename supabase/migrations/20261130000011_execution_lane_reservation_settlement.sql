-- Atomically close a terminal execution lane's parent reservation ledger.
-- Attempt-level receipts remain child evidence; this transaction is the only
-- command that converts their parent holds into account-level settled usage.
begin;

grant select, update on public.runs, public.run_lanes,
  public.reservations, public.budget_accounts to noitra_rpc_owner;
grant references on public.runs, public.run_lanes to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.execution_node_route_jobs,
  private.execution_attempts, private.execution_attempt_resource_settlements to noitra_rpc_owner;
grant select, insert on public.route_allocation_movements to noitra_rpc_owner;
grant execute on function private.reject_append_only_change() to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.execution_lane_reservation_settlements (
  workspace_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  settlement_digest text not null check (settlement_digest ~ '^[0-9a-f]{64}$'),
  receipt jsonb not null check (jsonb_typeof(receipt) = 'object'
    and octet_length(convert_to(receipt::text,'UTF8')) <= 65536),
  canonical_receipt_body bytea not null check (octet_length(canonical_receipt_body) between 1 and 65536),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, run_id, lane_id),
  foreign key (workspace_id, run_id) references public.runs(workspace_id,id) on delete restrict,
  foreign key (workspace_id, lane_id) references public.run_lanes(workspace_id,id) on delete restrict,
  check (receipt->>'schemaVersion' = '1'
    and receipt->>'status' = 'settled'
    and receipt->>'settlementKind' = 'execution_lane_parent_reservations'
    and receipt->>'workspaceId' = workspace_id::text
    and receipt->>'runId' = run_id::text
    and receipt->>'laneId' = lane_id::text
    and receipt->>'settlementDigest' = settlement_digest
    and jsonb_typeof(receipt->'reservations') = 'array'
    and convert_from(canonical_receipt_body,'UTF8')::jsonb = receipt - 'settlementDigest'
    and encode(extensions.digest(canonical_receipt_body,'sha256'),'hex') = settlement_digest)
);
create trigger execution_lane_reservation_settlements_append_only
  before update or delete on private.execution_lane_reservation_settlements
  for each row execute function private.reject_append_only_change();
alter table private.execution_lane_reservation_settlements enable row level security;
revoke all on private.execution_lane_reservation_settlements
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.execution_lane_reservation_settlements to noitra_rpc_owner;

create function private.settle_execution_lane_reservations_v1(
  p_workspace_id uuid,
  p_run_id uuid,
  p_lane_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_existing private.execution_lane_reservation_settlements%rowtype;
  v_reservation public.reservations%rowtype;
  v_account_totals record;
  v_node_count integer;
  v_reservation_count integer := 0;
  v_reservations jsonb := '[]'::jsonb;
  v_receipt jsonb;
  v_receipt_body bytea;
  v_digest text;
  v_free numeric;
  v_allocated numeric;
  v_in_flight numeric;
  v_unknown numeric;
  v_consumed numeric;
  v_released numeric;
  v_account_reserved numeric;
  v_account_consumed numeric;
  v_event_key text;
begin
  if p_workspace_id is null or p_run_id is null or p_lane_id is null then
    raise exception 'EXECUTION_LANE_SETTLEMENT_SCOPE_INVALID' using errcode = 'P0001';
  end if;

  -- Match run/lane terminal writers, then take the same job -> attempt -> hold
  -- order used by attempt settlement and route allocation movements.
  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = p_run_id for update;
  if not found then raise exception 'EXECUTION_LANE_SETTLEMENT_RUN_NOT_FOUND' using errcode = 'P0001'; end if;
  select * into v_lane from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = p_run_id and l.id = p_lane_id for update;
  if not found or v_lane.status not in ('succeeded','failed','cancelled') then
    raise exception 'EXECUTION_LANE_SETTLEMENT_NOT_TERMINAL' using errcode = 'P0001';
  end if;

  select * into v_existing from private.execution_lane_reservation_settlements s
   where s.workspace_id = p_workspace_id and s.run_id = p_run_id and s.lane_id = p_lane_id;
  if found then
    if convert_from(v_existing.canonical_receipt_body,'UTF8')::jsonb <> v_existing.receipt - 'settlementDigest'
       or encode(extensions.digest(v_existing.canonical_receipt_body,'sha256'),'hex') <> v_existing.settlement_digest
       or v_existing.receipt->>'settlementDigest' <> v_existing.settlement_digest
       or exists (select 1 from public.reservations r where r.workspace_id = p_workspace_id
         and r.run_id = p_run_id and r.lane_id = p_lane_id and r.state = 'held')
       or exists (select 1 from jsonb_array_elements(v_existing.receipt->'reservations') as entries(item)
         left join public.reservations r on r.workspace_id = p_workspace_id
           and r.idempotency_key = item->>'reservationKey'
         where r.state is distinct from 'settled'
           or r.settled_units::text is distinct from item->>'consumedUnits'
           or r.budget_account_id::text is distinct from item->>'budgetAccountId'
           or r.resource_unit is distinct from item->>'resourceUnit') then
      raise exception 'EXECUTION_LANE_SETTLEMENT_REPLAY_MISMATCH' using errcode = '23514';
    end if;
    return v_existing.receipt || jsonb_build_object('replayed',true);
  end if;

  perform 1 from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.run_id = p_run_id and j.lane_id = p_lane_id
   order by j.execution_job_id for update;
  get diagnostics v_node_count = row_count;
  if v_node_count = 0 or exists (
    select 1 from private.execution_node_jobs j where j.workspace_id = p_workspace_id
      and j.run_id = p_run_id and j.lane_id = p_lane_id
      and j.state not in ('succeeded','failed','blocked','cancelled')
  ) then
    raise exception 'EXECUTION_LANE_SETTLEMENT_NODES_UNRESOLVED' using errcode = 'P0001';
  end if;

  perform 1 from private.execution_node_route_jobs j
   where j.workspace_id = p_workspace_id and j.run_id = p_run_id and j.lane_id = p_lane_id
   order by j.route_job_id for update;
  if exists (
    select 1 from private.execution_node_route_jobs j where j.workspace_id = p_workspace_id
      and j.run_id = p_run_id and j.lane_id = p_lane_id
      and j.state not in ('authorized','blocked','cancelled')
  ) then
    raise exception 'EXECUTION_LANE_SETTLEMENT_ROUTE_JOBS_UNRESOLVED' using errcode = 'P0001';
  end if;

  perform 1 from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.run_id = p_run_id and a.lane_id = p_lane_id
   order by a.attempt_id for update;
  if exists (
    select 1 from private.execution_attempts a where a.workspace_id = p_workspace_id
      and a.run_id = p_run_id and a.lane_id = p_lane_id
      and (a.settlement_state not in ('settled','adjusted')
        or a.dispatch_state not in ('known_not_sent','definitive_rejected','finished')
        or (a.dispatch_state = 'finished'
          and a.request_proof_body->>'credentialSourceKind' = 'byok_entitlement'
          and not exists (select 1 from private.execution_attempt_resource_settlements s
            where s.workspace_id = a.workspace_id and s.attempt_id = a.attempt_id
              and s.request_proof_digest = a.request_proof_digest
              and s.settlement_digest = s.receipt->>'settlementDigest')))
  ) then
    raise exception 'EXECUTION_LANE_SETTLEMENT_ATTEMPTS_UNRESOLVED' using errcode = 'P0001';
  end if;

  perform 1 from public.reservations r
   where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
     and r.state = 'held'
   order by r.budget_account_id,r.resource_unit collate "C",r.idempotency_key collate "C"
   for update;
  if exists (select 1 from public.reservations r where r.workspace_id = p_workspace_id
    and r.run_id = p_run_id and r.lane_id = p_lane_id and r.state not in ('held','settled','released','overage')) then
    raise exception 'EXECUTION_LANE_SETTLEMENT_RESERVATION_STATE_INVALID' using errcode = '23514';
  end if;

  -- Preflight the entire parent ledger before any release, reservation, or
  -- account counter write. No unknown or live child balance can be forgiven.
  for v_reservation in
    select r.* from public.reservations r
     where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
       and r.state = 'held'
     order by r.budget_account_id,r.resource_unit collate "C",r.idempotency_key collate "C"
  loop
    select v_reservation.reserved_units::numeric
         - coalesce(sum(m.units) filter (where m.from_bucket = 'free_within_lane'),0::numeric)
         + coalesce(sum(m.units) filter (where m.to_bucket = 'free_within_lane'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'allocated_to_nodes'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'allocated_to_nodes'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'attempt_in_flight'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'attempt_in_flight'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'retained_unknown'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'retained_unknown'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'consumed_from_hold'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'consumed_from_hold'),0::numeric),
      coalesce(sum(m.units) filter (where m.to_bucket = 'released_from_hold'),0::numeric)
         - coalesce(sum(m.units) filter (where m.from_bucket = 'released_from_hold'),0::numeric)
      into v_free,v_allocated,v_in_flight,v_unknown,v_consumed,v_released
      from public.route_allocation_movements m
     where m.workspace_id = p_workspace_id and m.reservation_key = v_reservation.idempotency_key
       and m.run_id = p_run_id and m.lane_id = p_lane_id
       and m.budget_account_id = v_reservation.budget_account_id
       and m.resource_unit = v_reservation.resource_unit;
    if v_free < 0 or v_allocated <> 0 or v_in_flight <> 0 or v_unknown <> 0
       or v_consumed < 0 or v_released <> 0
       or v_free + v_allocated + v_in_flight + v_unknown + v_consumed + v_released
         <> v_reservation.reserved_units then
      raise exception 'EXECUTION_LANE_SETTLEMENT_LEDGER_UNRESOLVED' using errcode = '23514';
    end if;
    v_reservations := v_reservations || jsonb_build_array(jsonb_build_object(
      'reservationKey',v_reservation.idempotency_key,'budgetAccountId',v_reservation.budget_account_id,
      'resourceUnit',v_reservation.resource_unit,'reservedUnits',v_reservation.reserved_units::text,
      'consumedUnits',v_consumed::bigint::text,'releasedUnits',v_free::bigint::text));
    v_reservation_count := v_reservation_count + 1;
  end loop;
  if v_reservation_count = 0 then
    raise exception 'EXECUTION_LANE_SETTLEMENT_RESERVATIONS_MISSING' using errcode = '23514';
  end if;

  -- All account locks follow reservation locks and are acquired in stable order.
  perform 1 from public.budget_accounts b
   where b.workspace_id = p_workspace_id and exists (
     select 1 from public.reservations r where r.workspace_id = b.workspace_id
       and r.run_id = p_run_id and r.lane_id = p_lane_id and r.state = 'held'
       and r.budget_account_id = b.id)
   order by b.id for update;

  v_receipt := jsonb_build_object('schemaVersion',1,'status','settled',
    'settlementKind','execution_lane_parent_reservations','workspaceId',p_workspace_id,
    'runId',p_run_id,'laneId',p_lane_id,'reservations',v_reservations);
  v_receipt_body := convert_to(v_receipt::text,'UTF8');
  v_digest := encode(extensions.digest(v_receipt_body,'sha256'),'hex');
  v_receipt := v_receipt || jsonb_build_object('settlementDigest',v_digest);

  for v_reservation in
    select r.* from public.reservations r
     where r.workspace_id = p_workspace_id and r.run_id = p_run_id and r.lane_id = p_lane_id
       and r.state = 'held'
     order by r.budget_account_id,r.resource_unit collate "C",r.idempotency_key collate "C"
  loop
    select (item->>'releasedUnits')::bigint,(item->>'consumedUnits')::bigint
      into v_free,v_consumed
      from jsonb_array_elements(v_reservations) as entries(item)
     where item->>'reservationKey' = v_reservation.idempotency_key;
    if v_free > 0 then
      v_event_key := 'lane-settlement:' || encode(extensions.digest(convert_to(
        v_reservation.idempotency_key,'UTF8'),'sha256'),'hex');
      insert into public.route_allocation_movements(
        workspace_id,reservation_key,run_id,lane_id,budget_account_id,resource_unit,
        allocation_id,idempotency_key,from_bucket,to_bucket,units,evidence_digest
      ) values (p_workspace_id,v_reservation.idempotency_key,p_run_id,p_lane_id,
        v_reservation.budget_account_id,v_reservation.resource_unit,null,v_event_key,
        'free_within_lane','released_from_hold',v_free::bigint,null);
    end if;
    update public.reservations set state = 'settled',settled_units = v_consumed::bigint,settled_at = v_now
     where workspace_id = p_workspace_id and idempotency_key = v_reservation.idempotency_key and state = 'held';
    if not found then raise exception 'EXECUTION_LANE_SETTLEMENT_RESERVATION_RACE' using errcode = '40001'; end if;
  end loop;

  for v_account_totals in
    select (item->>'budgetAccountId')::uuid as budget_account_id,
      sum((item->>'reservedUnits')::numeric) as reserved_units,
      sum((item->>'consumedUnits')::numeric) as consumed_units
      from jsonb_array_elements(v_reservations) as entries(item)
     group by (item->>'budgetAccountId')::uuid order by (item->>'budgetAccountId')::uuid
  loop
    update public.budget_accounts b set held_units = (b.held_units::numeric-v_account_totals.reserved_units)::bigint,
      spent_units = (b.spent_units::numeric+v_account_totals.consumed_units)::bigint,
      revision = b.revision+1
     where b.workspace_id = p_workspace_id and b.id = v_account_totals.budget_account_id
       and b.held_units::numeric >= v_account_totals.reserved_units
       and b.held_units::numeric = v_account_totals.reserved_units + coalesce((
         select sum(r.reserved_units)::numeric from public.reservations r
          where r.workspace_id = p_workspace_id and r.budget_account_id = v_account_totals.budget_account_id
            and r.state = 'held'),0::numeric)
       and b.spent_units::numeric = v_account_totals.consumed_units + coalesce((
         select sum(r.settled_units)::numeric from public.reservations r
          where r.workspace_id = p_workspace_id and r.budget_account_id = v_account_totals.budget_account_id
            and r.state in ('settled','overage')
            and not exists (select 1 from jsonb_array_elements(v_reservations) as entries(item)
              where item->>'reservationKey' = r.idempotency_key)),0::numeric)
       and b.revision < 9223372036854775807
       and b.spent_units::numeric+v_account_totals.consumed_units <= 9223372036854775807::numeric;
    if not found then raise exception 'EXECUTION_LANE_SETTLEMENT_ACCOUNT_COUNTER_CONFLICT' using errcode = '40001'; end if;
  end loop;

  insert into private.execution_lane_reservation_settlements(
    workspace_id,run_id,lane_id,settlement_digest,receipt,canonical_receipt_body
  ) values (p_workspace_id,p_run_id,p_lane_id,v_digest,v_receipt,v_receipt_body);
  return v_receipt || jsonb_build_object('replayed',false);
end
$$;

alter function private.settle_execution_lane_reservations_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.settle_execution_lane_reservations_v1(uuid,uuid,uuid)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.settle_execution_lane_reservations_v1(uuid,uuid,uuid) to noitra_worker;

create function private.settle_byok_parent_hold_before_success_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status is distinct from 'succeeded' and new.status = 'succeeded'
     and exists (select 1 from public.runs r where r.workspace_id = new.workspace_id
       and r.id = new.run_id and r.manifest->>'billingMode' = 'provider_direct_byok')
     and exists (select 1 from private.execution_node_jobs j where j.workspace_id = new.workspace_id
       and j.run_id = new.run_id and j.lane_id = new.id) then
    perform private.settle_execution_lane_reservations_v1(new.workspace_id,new.run_id,new.id);
  end if;
  return new;
end
$$;
alter function private.settle_byok_parent_hold_before_success_v1() owner to noitra_rpc_owner;
revoke all on function private.settle_byok_parent_hold_before_success_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.settle_byok_parent_hold_before_success_v1() to postgres;
reset role;
create trigger settle_byok_parent_hold_before_success
  after update of status on public.run_lanes
  for each row execute function private.settle_byok_parent_hold_before_success_v1();

reset role;
commit;
