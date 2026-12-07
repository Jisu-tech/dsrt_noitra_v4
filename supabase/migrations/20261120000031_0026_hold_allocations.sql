-- N4-07 allocations are a subledger of N4-01 reservations, never a second wallet.
-- Authored proposal only; do not apply until the full chain is PostgreSQL-qualified.

-- Normalize legacy labels without changing their integer unit values.
alter table public.budget_accounts drop constraint budget_accounts_resource_unit_check;
alter table public.reservations drop constraint reservations_resource_unit_check;
update public.budget_accounts set resource_unit = 'usd_micros' where resource_unit = 'microdollar';
update public.budget_accounts set resource_unit = 'concurrency' where resource_unit = 'concurrent_lane';
update public.reservations set resource_unit = 'usd_micros' where resource_unit = 'microdollar';
update public.reservations set resource_unit = 'concurrency' where resource_unit = 'concurrent_lane';
alter table public.budget_accounts add constraint budget_accounts_resource_unit_check
  check (resource_unit in ('request', 'usd_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms'));
alter table public.reservations add constraint reservations_resource_unit_check
  check (resource_unit in ('request', 'usd_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms'));

alter table public.budget_accounts
  add constraint budget_accounts_workspace_id_resource_key unique (workspace_id, id, resource_unit);
alter table public.reservations
  add constraint reservations_allocation_parent_key
  unique (workspace_id, idempotency_key, run_id, lane_id, budget_account_id, resource_unit);

create table public.route_hold_allocations (
  workspace_id uuid not null,
  allocation_id uuid not null default gen_random_uuid(),
  route_binding_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  reservation_key text not null,
  budget_account_id uuid not null,
  resource_unit text not null check (resource_unit in ('request', 'usd_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms')),
  window_ref text not null check (window_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  upper_units bigint not null check (upper_units > 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, allocation_id),
  unique (workspace_id, route_binding_id, budget_account_id, resource_unit, window_ref),
  unique (workspace_id, allocation_id, run_id, lane_id, resource_unit),
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation)
    references public.route_bindings(workspace_id, route_binding_id, run_id, lane_id, stage_generation) on delete restrict,
  foreign key (workspace_id, reservation_key, run_id, lane_id, budget_account_id, resource_unit)
    references public.reservations(workspace_id, idempotency_key, run_id, lane_id, budget_account_id, resource_unit) on delete restrict,
  foreign key (workspace_id, budget_account_id, resource_unit)
    references public.budget_accounts(workspace_id, id, resource_unit) on delete restrict
);
create index route_hold_allocations_parent
  on public.route_hold_allocations(workspace_id, reservation_key, allocation_id);
create index route_hold_allocations_binding
  on public.route_hold_allocations(workspace_id, route_binding_id, resource_unit, budget_account_id);

-- Each row moves units between mutually exclusive buckets within one admitted parent hold.
-- A null allocation_id is reserved for a parent-level release from free hold capacity.
create table public.route_allocation_movements (
  workspace_id uuid not null,
  movement_id uuid not null default gen_random_uuid(),
  reservation_key text not null,
  run_id uuid not null,
  lane_id uuid not null,
  budget_account_id uuid not null,
  resource_unit text not null check (resource_unit in ('request', 'usd_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms')),
  allocation_id uuid,
  idempotency_key text not null check (length(idempotency_key) between 8 and 180),
  from_bucket text not null check (from_bucket in (
    'free_within_lane', 'allocated_to_nodes', 'attempt_in_flight', 'retained_unknown', 'consumed_from_hold', 'released_from_hold')),
  to_bucket text not null check (to_bucket in (
    'free_within_lane', 'allocated_to_nodes', 'attempt_in_flight', 'retained_unknown', 'consumed_from_hold', 'released_from_hold')),
  units bigint not null check (units > 0),
  evidence_digest text check (evidence_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, movement_id),
  unique (workspace_id, idempotency_key),
  foreign key (workspace_id, reservation_key, run_id, lane_id, budget_account_id, resource_unit)
    references public.reservations(workspace_id, idempotency_key, run_id, lane_id, budget_account_id, resource_unit) on delete restrict,
  foreign key (workspace_id, allocation_id, run_id, lane_id, resource_unit)
    references public.route_hold_allocations(workspace_id, allocation_id, run_id, lane_id, resource_unit) on delete restrict,
  check (from_bucket <> to_bucket),
  check (
    (allocation_id is null and from_bucket = 'free_within_lane' and to_bucket = 'released_from_hold')
    or (allocation_id is not null and (
      (from_bucket = 'free_within_lane' and to_bucket = 'allocated_to_nodes')
      or (from_bucket = 'allocated_to_nodes' and to_bucket in ('free_within_lane', 'attempt_in_flight', 'consumed_from_hold', 'released_from_hold'))
      or (from_bucket = 'attempt_in_flight' and to_bucket in ('free_within_lane', 'retained_unknown', 'consumed_from_hold', 'released_from_hold'))
      or (from_bucket = 'retained_unknown' and to_bucket in ('consumed_from_hold', 'released_from_hold'))
    ))
  ),
  check ((to_bucket in ('attempt_in_flight', 'retained_unknown', 'consumed_from_hold') and evidence_digest is not null)
      or (to_bucket in ('allocated_to_nodes', 'released_from_hold') and evidence_digest is null)
      or (to_bucket = 'free_within_lane' and evidence_digest is not null))
);
create index route_allocation_movements_parent
  on public.route_allocation_movements(workspace_id, reservation_key, created_at, movement_id);
create index route_allocation_movements_allocation
  on public.route_allocation_movements(workspace_id, allocation_id, created_at, movement_id)
  where allocation_id is not null;

create table public.route_bound_node_allocations (
  workspace_id uuid not null,
  route_binding_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null,
  node_id text not null,
  allocation_id uuid not null,
  allocation_run_id uuid not null,
  allocation_lane_id uuid not null,
  resource_unit text not null check (resource_unit in ('request', 'usd_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms')),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, route_binding_id, node_id, allocation_id),
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    references public.route_bound_nodes(workspace_id, route_binding_id, run_id, lane_id, stage_generation, node_id) on delete restrict,
  foreign key (workspace_id, allocation_id, allocation_run_id, allocation_lane_id, resource_unit)
    references public.route_hold_allocations(workspace_id, allocation_id, run_id, lane_id, resource_unit) on delete restrict
);

create trigger route_hold_allocations_append_only before update or delete on public.route_hold_allocations
  for each row execute function private.reject_append_only_change();
create trigger route_allocation_movements_append_only before update or delete on public.route_allocation_movements
  for each row execute function private.reject_append_only_change();
create trigger route_bound_node_allocations_append_only before update or delete on public.route_bound_node_allocations
  for each row execute function private.reject_append_only_change();

alter table public.route_hold_allocations enable row level security;
alter table public.route_allocation_movements enable row level security;
alter table public.route_bound_node_allocations enable row level security;
revoke all on public.route_hold_allocations, public.route_allocation_movements, public.route_bound_node_allocations
  from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on public.route_hold_allocations, public.route_allocation_movements,
  public.route_bound_node_allocations to noitra_rpc_owner;
grant select, update on public.budget_accounts, public.reservations to noitra_rpc_owner;
grant select on public.route_bindings, public.route_bound_nodes to noitra_rpc_owner;
