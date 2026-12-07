-- Permit a plan-free Work/raw BYOK baseline decision while preserving the
-- existing search and WAR baseline mode/lane combinations.
begin;

do $$
declare
  v_constraint text;
begin
  select c.conname into v_constraint
    from pg_catalog.pg_constraint c
   where c.conrelid = 'public.route_decisions'::regclass
     and c.contype = 'c'
     and pg_catalog.pg_get_constraintdef(c.oid) like '%decision_kind%'
     and pg_catalog.pg_get_constraintdef(c.oid) like '%baseline_contract_digest%'
     and pg_catalog.pg_get_constraintdef(c.oid) like '%war_soul%'
     and pg_catalog.pg_get_constraintdef(c.oid) like '%war_noitra%'
   order by c.conname
   limit 1;
  if v_constraint is null then
    raise exception 'ROUTE_DECISION_MODE_CONSTRAINT_NOT_FOUND' using errcode = 'P0001';
  end if;
  execute pg_catalog.format('alter table public.route_decisions drop constraint %I', v_constraint);
end
$$;

alter table public.route_decisions
  add constraint route_decisions_kind_mode_lane_v2 check (
    (decision_kind = 'search' and mode = 'work' and lane_kind = 'noitra'
      and plan_digest is not null and baseline_contract_digest is null and plan_decision_id is not null)
    or (decision_kind = 'search' and mode = 'war_soul' and lane_kind = 'soul'
      and plan_digest is not null and baseline_contract_digest is null and plan_decision_id is not null)
    or (decision_kind = 'search' and mode = 'war_noitra' and lane_kind = 'noitra'
      and plan_digest is not null and baseline_contract_digest is null and plan_decision_id is not null)
    or (decision_kind = 'baseline' and mode in ('work','war_soul','war_noitra') and lane_kind = 'raw'
      and plan_digest is null and baseline_contract_digest is not null and plan_decision_id is null)
  );

commit;
