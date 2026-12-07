-- Keep provider-direct tariff exposure separate from Noitra managed-pool spend.
-- This resource is an internal quota unit; it is not an invoice, payment, or
-- guarantee about the amount the external provider will bill.

begin;

alter table public.budget_accounts drop constraint budget_accounts_resource_unit_check;
alter table public.budget_accounts add constraint budget_accounts_resource_unit_check
  check (resource_unit in ('request', 'usd_micros', 'provider_exposure_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms'));

alter table public.reservations drop constraint reservations_resource_unit_check;
alter table public.reservations add constraint reservations_resource_unit_check
  check (resource_unit in ('request', 'usd_micros', 'provider_exposure_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms'));

alter table public.route_hold_allocations drop constraint route_hold_allocations_resource_unit_check;
alter table public.route_hold_allocations add constraint route_hold_allocations_resource_unit_check
  check (resource_unit in ('request', 'usd_micros', 'provider_exposure_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms'));

alter table public.route_allocation_movements drop constraint route_allocation_movements_resource_unit_check;
alter table public.route_allocation_movements add constraint route_allocation_movements_resource_unit_check
  check (resource_unit in ('request', 'usd_micros', 'provider_exposure_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms'));

alter table public.route_bound_node_allocations drop constraint route_bound_node_allocations_resource_unit_check;
alter table public.route_bound_node_allocations add constraint route_bound_node_allocations_resource_unit_check
  check (resource_unit in ('request', 'usd_micros', 'provider_exposure_micros', 'token', 'credit_unit', 'concurrency', 'compute_ms'));

commit;
