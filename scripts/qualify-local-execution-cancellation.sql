-- Rollback-only behavior qualification for the lease-preserving execution
-- cancellation handshake and parent reservation settlement on isolated noitra-n4-qual.
-- No hosted database or provider request is used.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local idle_in_transaction_session_timeout = '45s';

do $$
begin
  if current_database() <> 'postgres' or current_user <> 'postgres'
     or split_part(current_setting('server_version'),'.',1)::integer <> 17
 or (select count(*) from supabase_migrations.schema_migrations) <>276
     or (select version from supabase_migrations.schema_migrations order by version desc limit 1)
 <> '20261207000011' then
    raise exception 'LOCAL_CANCELLATION_QUALIFICATION_BASELINE_MISMATCH';
  end if;
  if not exists(select 1 from pg_catalog.pg_trigger t
      where t.tgrelid='public.run_lanes'::regclass
        and t.tgname='request_execution_lane_sibling_cancellation'
        and not t.tgisinternal and t.tgenabled='O') then
    raise exception 'LOCAL_CANCELLATION_TRIGGER_NOT_ENABLED';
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
  v_job uuid := gen_random_uuid();
  v_sibling_job uuid := gen_random_uuid();
  v_binding uuid := gen_random_uuid();
  v_decision uuid := gen_random_uuid();
  v_outbox uuid := gen_random_uuid();
  v_worker uuid := gen_random_uuid();
  v_routing_job uuid := gen_random_uuid();
  v_deployment uuid := gen_random_uuid();
  v_capability uuid := gen_random_uuid();
  v_tariff uuid := gen_random_uuid();
  v_grant uuid := gen_random_uuid();
  v_fence bigint := 7;
  v_sibling_fence bigint := 8;
  v_lease_until timestamptz := clock_timestamp() + interval '5 minutes';
  v_deadline timestamptz := clock_timestamp() + interval '10 minutes';
  v_decision_input jsonb := '{"qualification":true}'::jsonb;
  v_decision_body jsonb;
  v_binding_body jsonb;
  v_bound_node jsonb;
  v_digest text := repeat('1',64);
  v_allocation_digest text := repeat('2',64);
  v_email text := 'noitra-cancellation-qualification-' || gen_random_uuid()::text || '@example.invalid';
  v_event_count integer;
  v_node private.execution_node_jobs%rowtype;
  v_account uuid;
  v_resource text;
begin
  insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,
    raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
  values(v_user,'authenticated','authenticated',v_email,'',clock_timestamp(),
    '{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,clock_timestamp(),clock_timestamp());
  insert into public.workspaces(name) values('Local cancellation qualification') returning id into v_workspace;
  insert into public.memberships(workspace_id,user_id,role,state)
    values(v_workspace,v_user,'owner','active');
  insert into public.input_snapshots(workspace_id,schema_version,digest,payload,created_by)
    values(v_workspace,1,repeat('d',64),'{}'::jsonb,v_user) returning id into v_input;
  insert into public.quotes(workspace_id,user_id,request_digest,proposal,expires_at,pins,limits)
    values(v_workspace,v_user,repeat('e',64),'{}'::jsonb,clock_timestamp()+interval '1 hour',
      '{}'::jsonb,'{}'::jsonb) returning id into v_quote;
  insert into public.runs(workspace_id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
    values(v_workspace,v_user,'work','running',v_input,v_quote,repeat('f',64),
      '{"profile":"live","billingMode":"provider_direct_byok"}'::jsonb) returning id into v_run;
  insert into public.run_lanes(workspace_id,run_id,kind,status)
    values(v_workspace,v_run,'raw','running') returning id into v_lane;
  foreach v_resource in array array['request','token','compute_ms','provider_exposure_micros'] loop
    insert into public.budget_accounts(workspace_id,payer_ref,resource_unit,period_start,period_end,
      limit_units,held_units,spent_units)
    values(v_workspace,'qual-cancel:'||v_workspace::text,v_resource,clock_timestamp(),
      clock_timestamp()+interval '1 day',100,10,0) returning id into v_account;
    insert into public.reservations(workspace_id,run_id,lane_id,budget_account_id,resource_unit,
      idempotency_key,reserved_units,state)
    values(v_workspace,v_run,v_lane,v_account,v_resource,
      'qual-cancel-settle:'||v_lane::text||':'||v_resource,10,'held');
  end loop;

  -- The test needs a leased node whose full upstream routing lineage would
  -- require a provider-authorized route. Bypass FK triggers only for this
  -- synthetic row; restore normal trigger behavior before exercising the
  -- actual lane-cancellation trigger and worker RPCs. CHECK constraints remain
  -- enforced, and the entire transaction is rolled back below.
  set local session_replication_role = replica;
  v_decision_body := jsonb_build_object('status','selected','digest',v_digest);
  insert into public.route_decisions(
    workspace_id,route_decision_id,run_id,lane_id,stage_generation,mode,lane_kind,
    plan_decision_id,plan_candidate_id,plan_digest,policy_revision_id,catalog_snapshot_id,cost_model_revision_id,
    decision_kind,status,selection_basis,decision_input,decision_body,canonical_input,
    canonical_decision,input_digest,decision_digest,route_decision_digest,worker_id,lease_fence
  ) values(v_workspace,v_decision,v_run,v_lane,1,'work','noitra',gen_random_uuid(),gen_random_uuid(),
    repeat('3',64),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'search','selected','upper_bound',v_decision_input,v_decision_body,
    convert_to(v_decision_input::text,'UTF8'),convert_to(v_decision_body::text,'UTF8'),
    encode(extensions.digest(convert_to(v_decision_input::text,'UTF8'),'sha256'),'hex'),
    encode(extensions.digest(convert_to(v_decision_body::text,'UTF8'),'sha256'),'hex'),v_digest,v_worker,1);
  v_binding_body := jsonb_build_object('schemaVersion',1,'routeDecisionDigest',v_digest,
    'allocationSetDigest',v_allocation_digest);
  insert into public.route_bindings(
    workspace_id,route_binding_id,route_decision_id,run_id,lane_id,stage_generation,
    binding_digest,binding_body,canonical_body,route_decision_digest,allocation_set_digest,created_by
  ) values(v_workspace,v_binding,v_decision,v_run,v_lane,1,
    encode(extensions.digest(convert_to(v_binding_body::text,'UTF8'),'sha256'),'hex'),
    v_binding_body,convert_to(v_binding_body::text,'UTF8'),v_digest,v_allocation_digest,v_user);
  v_bound_node := jsonb_build_object('nodeId','qual-cancel-node','executionKind','model',
    'routeOptionId','provider-test','routeRevision','qual-v1','adapterRevision','qual-adapter-v1','deploymentRevisionId',null,
    'capabilityRevisionId',null,'tariffRevisionId',null,'routeControlEpoch','1',
    'credentialSourceKind','byok_entitlement','grantRef',v_grant::text,'credentialEpoch','1',
    'localAdapterProofRef',null,'localControlEpoch',null,'inputUpper','0','outputUpper','1',
    'requiredGateIds','[]'::jsonb,'attemptMax','1','deadlineUtc',v_deadline);
  v_bound_node := v_bound_node || jsonb_build_object('deploymentRevisionId',v_deployment::text,
    'capabilityRevisionId',v_capability::text,'tariffRevisionId',v_tariff::text);
  insert into public.route_bound_nodes(
    workspace_id,route_binding_id,run_id,lane_id,stage_generation,node_id,node_ordinal,
    execution_kind,route_option_id,route_revision,adapter_revision,deployment_revision_id,
    capability_revision_id,tariff_revision_id,route_control_epoch,credential_source_kind,
    grant_ref,credential_epoch,local_adapter_proof_ref,local_control_epoch,
    attempt_max,input_upper,output_upper,deadline_at,required_gate_ids,bound_node
  ) values(v_workspace,v_binding,v_run,v_lane,1,'qual-cancel-node',0,'model','provider-test','qual-v1',
    'qual-adapter-v1',v_deployment,v_capability,v_tariff,1,'byok_entitlement',v_grant,1,null,null,
    1,'0','1',v_deadline,'{}',v_bound_node);
  insert into public.route_bound_nodes(
    workspace_id,route_binding_id,run_id,lane_id,stage_generation,node_id,node_ordinal,
    execution_kind,route_option_id,route_revision,adapter_revision,deployment_revision_id,
    capability_revision_id,tariff_revision_id,route_control_epoch,credential_source_kind,
    grant_ref,credential_epoch,local_adapter_proof_ref,local_control_epoch,
    attempt_max,input_upper,output_upper,deadline_at,required_gate_ids,bound_node
  ) values(v_workspace,v_binding,v_run,v_lane,1,'qual-cancel-sibling',1,'model','provider-test','qual-v1',
    'qual-adapter-v1',v_deployment,v_capability,v_tariff,1,'byok_entitlement',v_grant,1,null,null,
    1,'0','1',v_deadline,'{}',v_bound_node || jsonb_build_object('nodeId','qual-cancel-sibling'));
  insert into private.route_execution_outbox(
    workspace_id,outbox_id,routing_job_id,route_binding_id,run_id,lane_id,stage_generation,
    binding_digest,event_type
  ) values(v_workspace,v_outbox,v_routing_job,v_binding,v_run,v_lane,1,
    encode(extensions.digest(convert_to(v_binding_body::text,'UTF8'),'sha256'),'hex'),'route_bound');
  insert into private.execution_node_jobs(
    workspace_id,execution_job_id,route_outbox_id,route_binding_id,route_decision_id,
    run_id,lane_id,stage_generation,node_id,node_ordinal,execution_kind,state,
    lease_owner,lease_until,fence,attempts
  ) values(v_workspace,v_job,v_outbox,v_binding,v_decision,
    v_run,v_lane,1,'qual-cancel-node',0,'model','leased',v_worker,v_lease_until,v_fence,1);
  insert into private.execution_node_jobs(
    workspace_id,execution_job_id,route_outbox_id,route_binding_id,route_decision_id,
    run_id,lane_id,stage_generation,node_id,node_ordinal,execution_kind,state,
    lease_owner,lease_until,fence,attempts
  ) values(v_workspace,v_sibling_job,v_outbox,v_binding,v_decision,
    v_run,v_lane,1,'qual-cancel-sibling',1,'model','leased',v_worker,v_lease_until,v_sibling_fence,1);
  set local session_replication_role = origin;

  update public.run_lanes set status='cancelled'
   where workspace_id=v_workspace and run_id=v_run and id=v_lane and status='running';

  select * into v_node from private.execution_node_jobs
   where workspace_id=v_workspace and execution_job_id=v_job;
  if v_node.state <> 'leased' or v_node.lease_owner <> v_worker
     or v_node.fence <> v_fence or v_node.lease_until is distinct from v_lease_until
     or v_node.finished_at is not null then
    raise exception 'LEASE_CHANGED_BEFORE_WORKER_ACKNOWLEDGMENT';
  end if;
  select count(*) into v_event_count from private.execution_node_job_events
   where workspace_id=v_workspace and execution_job_id=v_job
     and lease_fence=v_fence and event_type='cancel_requested'
     and reason_code='LANE_TERMINALIZED';
  if v_event_count <> 1 then raise exception 'CANCELLATION_REQUEST_EVENT_MISSING_OR_DUPLICATED'; end if;
  if (select count(*) from private.execution_node_jobs where workspace_id=v_workspace
      and run_id=v_run and lane_id=v_lane and state='leased' and lease_owner=v_worker) <> 2
     or (select count(*) from private.execution_node_job_events where workspace_id=v_workspace
       and run_id=v_run and lane_id=v_lane and event_type='cancel_requested'
       and reason_code='LANE_TERMINALIZED') <> 2 then
    raise exception 'CANCELLATION_DID_NOT_PRESERVE_AND_SIGNAL_ALL_LEASED_SIBLINGS';
  end if;
  if (select coalesce(sum(held_units),0) from public.budget_accounts where workspace_id=v_workspace) <> 40
     or (select count(*) from public.reservations where workspace_id=v_workspace and state='held') <> 4 then
    raise exception 'CANCELLATION_RELEASED_PARENT_HOLDS_BEFORE_NODE_ACK';
  end if;
  perform set_config('noitra.qual_workspace_id',v_workspace::text,true);
  perform set_config('noitra.qual_run_id',v_run::text,true);
  perform set_config('noitra.qual_job_id',v_job::text,true);
  perform set_config('noitra.qual_sibling_job_id',v_sibling_job::text,true);
  perform set_config('noitra.qual_worker_id',v_worker::text,true);
  perform set_config('noitra.qual_fence',v_fence::text,true);
  perform set_config('noitra.qual_sibling_fence',v_sibling_fence::text,true);
end
$$;

-- The local postgres role is intentionally not a member of noitra_worker.
-- Call SECURITY DEFINER RPCs as their owner, matching the local qualification
-- convention; execute grants are checked separately by hosted privilege audit.
set local role noitra_rpc_owner;
do $$
declare
  v_workspace uuid := current_setting('noitra.qual_workspace_id')::uuid;
  v_job uuid := current_setting('noitra.qual_job_id')::uuid;
  v_sibling_job uuid := current_setting('noitra.qual_sibling_job_id')::uuid;
  v_worker uuid := current_setting('noitra.qual_worker_id')::uuid;
  v_fence bigint := current_setting('noitra.qual_fence')::bigint;
  v_sibling_fence bigint := current_setting('noitra.qual_sibling_fence')::bigint;
  v_cancel_read jsonb;
  v_ack jsonb;
  v_parent jsonb;
  v_parent_replay jsonb;
begin
  v_cancel_read := private.read_execution_node_cancellation_v1(v_worker,v_workspace,v_job,v_fence);
  if v_cancel_read->>'cancellationRequested' <> 'true'
     or v_cancel_read->>'reasonCode' <> 'LANE_TERMINALIZED'
     or v_cancel_read->>'leaseFence' <> v_fence::text then
    raise exception 'WORKER_CANCELLATION_READ_MISMATCH';
  end if;
  v_ack := private.acknowledge_execution_node_cancellation_v1(v_worker,v_workspace,v_job,v_fence);
  if v_ack->>'state' <> 'cancelled' or v_ack->>'budgetHoldPreserved' <> 'true' then
    raise exception 'WORKER_CANCELLATION_ACK_MISMATCH';
  end if;
  begin
    v_parent := private.settle_execution_lane_reservations_v1(v_workspace,
      current_setting('noitra.qual_run_id')::uuid,
      (select id from public.run_lanes where workspace_id=v_workspace
        and run_id=current_setting('noitra.qual_run_id')::uuid and kind='raw'));
    raise exception 'PARENT_SETTLED_BEFORE_SIBLING_ACK';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'EXECUTION_LANE_SETTLEMENT_NODES_UNRESOLVED' then raise; end if;
  end;
  if (select coalesce(sum(held_units),0) from public.budget_accounts where workspace_id=v_workspace) <> 40
     or exists(select 1 from private.execution_lane_reservation_settlements where workspace_id=v_workspace) then
    raise exception 'PARENT_HOLDS_RELEASED_BEFORE_ALL_SIBLINGS_ACKNOWLEDGED';
  end if;
  v_cancel_read := private.read_execution_node_cancellation_v1(v_worker,v_workspace,v_sibling_job,v_sibling_fence);
  if v_cancel_read->>'cancellationRequested' <> 'true'
     or v_cancel_read->>'reasonCode' <> 'LANE_TERMINALIZED'
     or v_cancel_read->>'leaseFence' <> v_sibling_fence::text then
    raise exception 'SIBLING_WORKER_CANCELLATION_READ_MISMATCH';
  end if;
  v_ack := private.acknowledge_execution_node_cancellation_v1(v_worker,v_workspace,v_sibling_job,v_sibling_fence);
  if v_ack->>'state' <> 'cancelled' or v_ack->>'budgetHoldPreserved' <> 'true' then
    raise exception 'SIBLING_WORKER_CANCELLATION_ACK_MISMATCH';
  end if;
  v_parent := private.settle_execution_lane_reservations_v1(v_workspace,
    current_setting('noitra.qual_run_id')::uuid,
    (select id from public.run_lanes where workspace_id=v_workspace
      and run_id=current_setting('noitra.qual_run_id')::uuid and kind='raw'));
  if v_parent->>'status' <> 'settled' or v_parent->>'settlementKind' <> 'execution_lane_parent_reservations'
     or v_parent->>'replayed' <> 'false' then
    raise exception 'PARENT_RESERVATION_SETTLEMENT_RECEIPT_INVALID';
  end if;
  v_parent_replay := private.settle_execution_lane_reservations_v1(v_workspace,
    current_setting('noitra.qual_run_id')::uuid,
    (select id from public.run_lanes where workspace_id=v_workspace
      and run_id=current_setting('noitra.qual_run_id')::uuid and kind='raw'));
  if v_parent_replay->>'replayed' <> 'true'
     or v_parent_replay->>'settlementDigest' is distinct from v_parent->>'settlementDigest' then
    raise exception 'PARENT_RESERVATION_SETTLEMENT_REPLAY_INVALID';
  end if;
end
$$;
reset role;

do $$
declare
  v_workspace uuid := current_setting('noitra.qual_workspace_id')::uuid;
  v_job uuid := current_setting('noitra.qual_job_id')::uuid;
  v_fence bigint := current_setting('noitra.qual_fence')::bigint;
  v_sibling_job uuid := current_setting('noitra.qual_sibling_job_id')::uuid;
  v_sibling_fence bigint := current_setting('noitra.qual_sibling_fence')::bigint;
  v_node private.execution_node_jobs%rowtype;
  v_event_count integer;
  v_run uuid := current_setting('noitra.qual_run_id')::uuid;
begin
  select * into v_node from private.execution_node_jobs
   where workspace_id=v_workspace and execution_job_id=v_job;
  if v_node.state <> 'cancelled' or v_node.lease_owner is not null or v_node.lease_until is not null
     or v_node.fence <> v_fence or v_node.finished_at is null then
    raise exception 'WORKER_ACK_DID_NOT_CLEAR_LEASE_WITHOUT_CHANGING_FENCE';
  end if;
  select * into v_node from private.execution_node_jobs
   where workspace_id=v_workspace and execution_job_id=v_sibling_job;
  if v_node.state <> 'cancelled' or v_node.lease_owner is not null or v_node.lease_until is not null
     or v_node.fence <> v_sibling_fence or v_node.finished_at is null then
    raise exception 'SIBLING_WORKER_ACK_DID_NOT_CLEAR_LEASE_WITHOUT_CHANGING_FENCE';
  end if;
  select count(*) into v_event_count from private.execution_node_job_events
   where workspace_id=v_workspace and execution_job_id=v_job
     and lease_fence=v_fence and event_type='cancelled';
  if v_event_count <> 1 then raise exception 'WORKER_CANCELLATION_ACK_EVENT_MISSING'; end if;
  if (select count(*) from private.execution_node_job_events where workspace_id=v_workspace
      and event_type='cancel_requested' and reason_code='LANE_TERMINALIZED') <> 2
     or (select count(*) from private.execution_node_job_events where workspace_id=v_workspace
       and event_type='cancelled' and reason_code='LANE_TERMINALIZED') <> 2 then
    raise exception 'SIBLING_CANCELLATION_EVENTS_MISSING';
  end if;
  if (select count(*) from public.reservations where workspace_id=v_workspace
      and run_id=v_run and state='settled' and settled_units=0 and settled_at is not null) <> 4
     or (select count(*) from public.budget_accounts where workspace_id=v_workspace
       and held_units=0 and spent_units=0 and revision=2) <> 4
     or (select count(*) from public.route_allocation_movements where workspace_id=v_workspace
       and run_id=v_run and to_bucket='released_from_hold' and units=10) <> 4
     or (select count(*) from private.execution_lane_reservation_settlements where workspace_id=v_workspace
       and run_id=v_run) <> 1 then
    raise exception 'PARENT_RESERVATION_LEDGER_OR_RECEIPT_MISMATCH';
  end if;
end
$$;

rollback;
select 'ROLLBACK_ONLY_SIBLING_CANCELLATION_AND_PARENT_SETTLEMENT_PASSED' as qualification_result;


