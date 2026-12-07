-- Rollback-only behavior qualification for isolated supabase_db_noitra-n4-qual.
-- Preferred command: pnpm db:qualify-local-execution-settlement
-- Run with:
--   Get-Content scripts/qualify-local-execution-settlement.sql -Raw |
--     docker exec -i supabase_db_noitra-n4-qual psql -U postgres -d postgres -v ON_ERROR_STOP=1 -f -
-- No fixture row is committed. This probes fail-closed settlement boundaries;
-- it does not qualify successful settlement or provider execution.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local idle_in_transaction_session_timeout = '45s';
set constraints all deferred;

do $$
begin
  if current_database() <> 'postgres' or current_user <> 'postgres'
     or split_part(current_setting('server_version'),'.',1)::integer <> 17
 or (select count(*) from supabase_migrations.schema_migrations) <>276
     or (select version from supabase_migrations.schema_migrations order by version desc limit 1)
 <> '20261207000011' then
    raise exception 'LOCAL_SETTLEMENT_QUALIFICATION_BASELINE_MISMATCH';
  end if;
end
$$;

do $$
declare
  v_user uuid := gen_random_uuid();
  v_workspace uuid;
  v_input uuid;
  v_quote uuid;
  v_run uuid;
  v_lane uuid;
  v_email text := 'noitra-settlement-qualification-' || gen_random_uuid()::text || '@example.invalid';
  v_receipts integer;
  v_movements integer;
begin
  insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,
    raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
  values(v_user,'authenticated','authenticated',v_email,'',clock_timestamp(),
    '{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,clock_timestamp(),clock_timestamp());

  insert into public.workspaces(name) values('Local settlement qualification') returning id into v_workspace;
  insert into public.memberships(workspace_id,user_id,role,state)
    values(v_workspace,v_user,'owner','active');
  insert into public.input_snapshots(workspace_id,schema_version,digest,payload,created_by)
    values(v_workspace,1,repeat('a',64),'{}'::jsonb,v_user) returning id into v_input;
  insert into public.quotes(workspace_id,user_id,request_digest,proposal,expires_at,pins,limits)
    values(v_workspace,v_user,repeat('b',64),'{}'::jsonb,clock_timestamp()+interval '1 hour',
      '{}'::jsonb,'{}'::jsonb) returning id into v_quote;
  insert into public.runs(workspace_id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
    values(v_workspace,v_user,'work','running',v_input,v_quote,repeat('c',64),
      '{"profile":"live","billingMode":"provider_direct_byok"}'::jsonb) returning id into v_run;
  insert into public.run_lanes(workspace_id,run_id,kind,status)
    values(v_workspace,v_run,'raw','running') returning id into v_lane;
  update public.run_lanes set status='failed'
    where workspace_id=v_workspace and run_id=v_run and id=v_lane;

  perform set_config('noitra.qual_workspace_id',v_workspace::text,true);
  perform set_config('noitra.qual_run_id',v_run::text,true);
  perform set_config('noitra.qual_lane_id',v_lane::text,true);
end
$$;

-- The local postgres login is allowed to SET ROLE noitra_rpc_owner, but not
-- directly to noitra_worker. The hosted audit separately verifies the
-- worker-only EXECUTE grant; call the SECURITY DEFINER RPCs as their owner here.
set local role noitra_rpc_owner;

do $$
declare
  v_workspace uuid := current_setting('noitra.qual_workspace_id')::uuid;
  v_run uuid := current_setting('noitra.qual_run_id')::uuid;
  v_lane uuid := current_setting('noitra.qual_lane_id')::uuid;
  v_receipts integer;
  v_movements integer;
begin

  begin
    perform private.settle_byok_execution_attempt_resources_v1(null,null,null,null,null);
    raise exception 'QUALIFICATION_EXPECTED_ATTEMPT_INPUT_REJECTION_MISSING';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'INVALID_BYOK_EXECUTION_RESOURCE_SETTLEMENT' then raise; end if;
  end;

  begin
    perform private.settle_execution_lane_reservations_v1(v_workspace,v_run,v_lane);
    raise exception 'QUALIFICATION_EXPECTED_EMPTY_LANE_REJECTION_MISSING';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'EXECUTION_LANE_SETTLEMENT_NODES_UNRESOLVED' then raise; end if;
  end;

  raise notice 'rollback-only settlement rejection checks passed';
end
$$;

reset role;

do $$
declare
  v_workspace uuid := current_setting('noitra.qual_workspace_id')::uuid;
  v_receipts integer;
  v_movements integer;
begin
  select count(*) into v_receipts from private.execution_attempt_resource_settlements
    where workspace_id=v_workspace;
  if v_receipts <> 0 then raise exception 'QUALIFICATION_ATTEMPT_RECEIPT_WRITTEN_ON_REJECTION'; end if;
  select count(*) into v_receipts from private.execution_lane_reservation_settlements
    where workspace_id=v_workspace;
  if v_receipts <> 0 then raise exception 'QUALIFICATION_PARENT_RECEIPT_WRITTEN_ON_REJECTION'; end if;
  select count(*) into v_movements from public.route_allocation_movements
    where workspace_id=v_workspace;
  if v_movements <> 0 then raise exception 'QUALIFICATION_MOVEMENT_WRITTEN_ON_REJECTION'; end if;
end
$$;

rollback;
select 'ROLLBACK_ONLY_SETTLEMENT_BOUNDARIES_PASSED' as qualification_result;


