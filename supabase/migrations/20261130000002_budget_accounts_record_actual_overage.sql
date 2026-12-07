-- Permit the ledger to record verified actual spend above an admitted limit.
-- Admission still checks available capacity; this removes only the accounting
-- constraint that would otherwise reject the real provider charge after send.
-- It does not authorize provider execution or release any budget hold.
begin;

do $$
declare
  v_expression text;
begin
  select pg_catalog.regexp_replace(pg_catalog.pg_get_expr(c.conbin, c.conrelid), '\s', '', 'g')
    into v_expression
    from pg_catalog.pg_constraint c
   where c.conrelid = 'public.budget_accounts'::regclass
     and c.conname = 'budget_accounts_check1'
     and c.contype = 'c';

  if v_expression is distinct from '((held_units+spent_units)<=limit_units)' then
    raise exception 'BUDGET_ACCOUNT_OVERAGE_CONSTRAINT_UNEXPECTED';
  end if;
end
$$;

alter table public.budget_accounts drop constraint budget_accounts_check1;

comment on column public.budget_accounts.spent_units is
  'The actual-spend projection may exceed limit_units when verified usage exceeds the admission bound; admission must continue to enforce available capacity.';

commit;
