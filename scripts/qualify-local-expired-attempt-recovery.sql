-- Rollback-only qualification for post-send worker lease expiry.
-- Target: isolated supabase_db_noitra-n4-qual; no hosted database is used.
-- Uses synthetic consumed-permit evidence; no provider request is sent.
begin;
set local lock_timeout='5s';
set local statement_timeout='45s';
set local idle_in_transaction_session_timeout='60s';
set constraints all deferred;

do $$
begin
  if current_database()<>'postgres' or current_user<>'postgres'
    or split_part(current_setting('server_version'),'.',1)::integer<>17
    or (select count(*) from supabase_migrations.schema_migrations)<>276
    or (select version from supabase_migrations.schema_migrations order by version desc limit 1)<>'20261207000011' then
    raise exception 'LOCAL_ATTEMPT_SETTLEMENT_QUALIFICATION_BASELINE_MISMATCH';
  end if;
end
$$;

do $$
declare
  v_user uuid:=gen_random_uuid(); v_workspace uuid; v_input uuid; v_quote uuid;
  v_run uuid; v_lane uuid; v_job uuid:=gen_random_uuid(); v_worker uuid:=gen_random_uuid();
  v_attempt uuid:=gen_random_uuid(); v_permit uuid:=gen_random_uuid();
  v_decision uuid:=gen_random_uuid(); v_binding uuid:=gen_random_uuid();
  v_outbox uuid:=gen_random_uuid(); v_routing_job uuid:=gen_random_uuid();
  v_deployment uuid:=gen_random_uuid(); v_capability uuid:=gen_random_uuid();
  v_tariff uuid:=gen_random_uuid(); v_grant uuid:=gen_random_uuid();
  v_binding_digest text; v_proof jsonb; v_proof_bytes bytea; v_proof_digest text;
  v_binding_body jsonb; v_bound_node jsonb; v_decision_body jsonb; v_decision_input jsonb:='{"qualification":true}'::jsonb;
  v_resource text; v_account uuid; v_reservation_key text; v_allocation uuid;
  v_finish timestamptz:=clock_timestamp()-interval '1 second';
  v_issued timestamptz; v_consumed timestamptz; v_expires timestamptz;
  v_estimate_core jsonb; v_estimate_bytes bytea; v_estimate_digest text; v_estimate jsonb;
  v_token_evidence jsonb; v_token_evidence_bytes bytea; v_token_evidence_digest text;
  v_cost_envelope text:=repeat('4',64); v_usage_digest text:=repeat('5',64);
  v_tariff_digest text:=repeat('6',64); v_rules_digest text:=repeat('7',64);
  v_policy_digest text:=repeat('b',64); v_classification_digest text:=repeat('c',64);
  v_classes jsonb:='["public"]'::jsonb;
  v_payload_digest text; v_email text:='noitra-attempt-settlement-'||gen_random_uuid()::text||'@example.invalid';
begin
  insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,
    raw_user_meta_data,created_at,updated_at)
  values(v_user,'authenticated','authenticated',v_email,'',clock_timestamp(),
    '{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,clock_timestamp(),clock_timestamp());
  insert into public.workspaces(name) values('Local attempt settlement qualification') returning id into v_workspace;
  insert into public.memberships(workspace_id,user_id,role,state) values(v_workspace,v_user,'owner','active');
  insert into public.input_snapshots(workspace_id,schema_version,digest,payload,created_by)
    values(v_workspace,1,repeat('a',64),'{}'::jsonb,v_user) returning id into v_input;
  insert into public.quotes(workspace_id,user_id,request_digest,proposal,expires_at,pins,limits)
    values(v_workspace,v_user,repeat('b',64),'{}'::jsonb,clock_timestamp()+interval '1 hour','{}'::jsonb,'{}'::jsonb)
    returning id into v_quote;
  insert into public.runs(workspace_id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
    values(v_workspace,v_user,'work','running',v_input,v_quote,repeat('c',64),
      '{"profile":"live","billingMode":"provider_direct_byok"}'::jsonb) returning id into v_run;
  insert into public.run_lanes(workspace_id,run_id,kind,status) values(v_workspace,v_run,'noitra','running') returning id into v_lane;
  insert into public.jobs(workspace_id,run_id,lane_id,kind,state,gate_state)
    values(v_workspace,v_run,v_lane,'noitra','ready','execution');

  foreach v_resource in array array['request','token','compute_ms','provider_exposure_micros'] loop
    insert into public.budget_accounts(workspace_id,payer_ref,resource_unit,period_start,period_end,limit_units,held_units)
    values(v_workspace,'qual-attempt:'||v_workspace::text,v_resource,clock_timestamp(),
      clock_timestamp()+interval '1 day',100000,case v_resource when 'request' then 1 when 'token' then 5
        when 'compute_ms' then 2000 else 10000 end) returning id into v_account;
    v_reservation_key:='qual-attempt:'||v_lane::text||':'||v_resource;
    insert into public.reservations(workspace_id,run_id,lane_id,budget_account_id,resource_unit,
      idempotency_key,reserved_units,state)
    values(v_workspace,v_run,v_lane,v_account,v_resource,v_reservation_key,
      case v_resource when 'request' then 1 when 'token' then 5 when 'compute_ms' then 2000 else 10000 end,'held');
  end loop;

  -- FKs and route publication triggers are bypassed only while constructing the
  -- synthetic route lineage. All checks remain active; normal trigger behavior
  -- is restored before resource movements and settlement RPCs run.
  set local session_replication_role=replica;
  v_decision_body:=jsonb_build_object('status','selected','digest',repeat('8',64));
  insert into public.route_decisions(workspace_id,route_decision_id,run_id,lane_id,stage_generation,
    mode,lane_kind,plan_decision_id,plan_candidate_id,plan_digest,policy_revision_id,catalog_snapshot_id,
    cost_model_revision_id,decision_kind,status,selection_basis,decision_input,decision_body,canonical_input,
    canonical_decision,input_digest,decision_digest,route_decision_digest,worker_id,lease_fence)
  values(v_workspace,v_decision,v_run,v_lane,1,'work','noitra',gen_random_uuid(),gen_random_uuid(),repeat('9',64),
    gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'search','selected','upper_bound',v_decision_input,
    v_decision_body,convert_to(v_decision_input::text,'UTF8'),convert_to(v_decision_body::text,'UTF8'),
    encode(extensions.digest(convert_to(v_decision_input::text,'UTF8'),'sha256'),'hex'),
    encode(extensions.digest(convert_to(v_decision_body::text,'UTF8'),'sha256'),'hex'),repeat('8',64),v_worker,1);
  v_binding_body:=jsonb_build_object('schemaVersion',1,'routeDecisionDigest',repeat('8',64),
    'allocationSetDigest',repeat('a',64),'dataPolicyDigest',v_policy_digest,
    'dataClassificationDigest',v_classification_digest,'requiredDataClasses',v_classes);
  v_binding_digest:=encode(extensions.digest(convert_to(v_binding_body::text,'UTF8'),'sha256'),'hex');
  insert into public.route_bindings(workspace_id,route_binding_id,route_decision_id,run_id,lane_id,
    stage_generation,binding_digest,binding_body,canonical_body,route_decision_digest,allocation_set_digest,created_by)
  values(v_workspace,v_binding,v_decision,v_run,v_lane,1,v_binding_digest,v_binding_body,
    convert_to(v_binding_body::text,'UTF8'),repeat('8',64),repeat('a',64),v_user);
  v_bound_node:=jsonb_build_object('nodeId','qual-settle-node','executionKind','model',
    'routeOptionId','provider-test','routeRevision','qual-route-v1','adapterRevision','qual-adapter-v1',
    'deploymentRevisionId',v_deployment::text,'capabilityRevisionId',v_capability::text,
    'tariffRevisionId',v_tariff::text,'routeControlEpoch','1','credentialSourceKind','byok_entitlement',
    'grantRef',v_grant::text,'credentialEpoch','1','localAdapterProofRef',null,'localControlEpoch',null,
    'inputUpper','100','outputUpper','100','requiredGateIds','[]'::jsonb,'attemptMax','1',
    'dataPolicyDigest',v_policy_digest,'dataClassificationDigest',v_classification_digest,
    'requiredDataClasses',v_classes,'allowedDataClasses',v_classes,'operation','chat.completion',
    'deadlineUtc',clock_timestamp()+interval '1 hour');
  insert into public.route_bound_nodes(workspace_id,route_binding_id,run_id,lane_id,stage_generation,
    node_id,node_ordinal,execution_kind,route_option_id,route_revision,adapter_revision,
    deployment_revision_id,capability_revision_id,tariff_revision_id,route_control_epoch,
    credential_source_kind,grant_ref,credential_epoch,attempt_max,input_upper,output_upper,
    deadline_at,required_gate_ids,bound_node)
  values(v_workspace,v_binding,v_run,v_lane,1,'qual-settle-node',0,'model','provider-test','qual-route-v1',
    'qual-adapter-v1',v_deployment,v_capability,v_tariff,1,'byok_entitlement',v_grant,1,1,'100','100',
    (v_bound_node->>'deadlineUtc')::timestamptz,'{}',v_bound_node);
  insert into private.route_execution_outbox(workspace_id,outbox_id,routing_job_id,route_binding_id,
    run_id,lane_id,stage_generation,binding_digest,event_type)
  values(v_workspace,v_outbox,v_routing_job,v_binding,v_run,v_lane,1,v_binding_digest,'route_bound');
  insert into private.execution_node_jobs(workspace_id,execution_job_id,route_outbox_id,route_binding_id,
    route_decision_id,run_id,lane_id,stage_generation,node_id,node_ordinal,execution_kind,state,
    lease_owner,lease_until,fence,attempts)
  values(v_workspace,v_job,v_outbox,v_binding,v_decision,v_run,v_lane,1,'qual-settle-node',0,'model','leased',
    v_worker,clock_timestamp()+interval '5 minutes',7,1);

  foreach v_resource in array array['request','token','compute_ms','provider_exposure_micros'] loop
    v_reservation_key:='qual-attempt:'||v_lane::text||':'||v_resource;
    select id into v_account from public.budget_accounts where workspace_id=v_workspace and resource_unit=v_resource;
    insert into public.route_hold_allocations(workspace_id,route_binding_id,run_id,lane_id,stage_generation,
      reservation_key,budget_account_id,resource_unit,window_ref,upper_units)
    values(v_workspace,v_binding,v_run,v_lane,1,v_reservation_key,v_account,v_resource,'qual-window',
      case v_resource when 'request' then 1 when 'token' then 5 when 'compute_ms' then 2000 else 10000 end)
    returning allocation_id into v_allocation;
    insert into public.route_bound_node_allocations(workspace_id,route_binding_id,run_id,lane_id,
      stage_generation,node_id,allocation_id,allocation_run_id,allocation_lane_id,resource_unit,upper_units)
    values(v_workspace,v_binding,v_run,v_lane,1,'qual-settle-node',v_allocation,v_run,v_lane,v_resource,
      case v_resource when 'request' then 1 when 'token' then 5 when 'compute_ms' then 2000 else 10000 end);
  end loop;

  v_payload_digest:=encode(extensions.digest(convert_to('x','UTF8'),'sha256'),'hex');
  v_issued:=v_finish-interval '3 seconds'; v_consumed:=v_finish-interval '2 seconds'; v_expires:=v_finish-interval '1 second';
  v_token_evidence:=jsonb_build_object('schemaVersion',1,'requestPayloadDigest',v_payload_digest,
    'method','empirical_calibrated_upper_bound','methodRevision','qual-local-v1',
    'tokenizerRevision','qual-tokenizer-v1','inputTokenUpperBound',10,'maxInputTokens',100,
    'reservedOutputTokens',10,'maxOutputTokens',100,'contextWindowTokens',200,
    'measuredAtUtc',to_char((v_finish-interval '4 seconds') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'validUntilUtc',to_char((v_finish+interval '1 hour') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
  v_token_evidence_bytes:=convert_to(v_token_evidence::text,'UTF8');
  v_token_evidence_digest:=encode(extensions.digest(v_token_evidence_bytes,'sha256'),'hex');
  v_proof:=jsonb_build_object('schemaVersion',1,'workspaceId',v_workspace,'runId',v_run,'laneId',v_lane,
    'attemptId',v_attempt,'nodeId','qual-settle-node','bindingGeneration',1,'attemptOrdinal',1,
    'adapterRevision','qual-adapter-v1','providerId',v_deployment,'modelIdentityId',gen_random_uuid(),
    'requestedModelId','provider/test-model','operation','chat.completion','dataPolicyDigest',repeat('b',64),
    'dataClassificationDigest',v_classification_digest,'requiredDataClasses',v_classes,'endpointConfigDigest',repeat('d',64),
    'deploymentRevisionId',v_deployment,'routeBindingDigest',v_binding_digest,'credentialSourceKind','byok_entitlement',
    'credentialEpoch',1,'requestPayloadDigest',v_payload_digest,'requestPayloadBytes',1,'maxRequestPayloadBytes',100,
    'inputTokenUpperBound',10,'maxInputTokens',100,'reservedOutputTokens',10,'maxOutputTokens',100,
    'contextWindowTokens',200,'tokenCountMethod','empirical_calibrated_upper_bound','tokenCountMethodRevision','qual-local-v1',
    'tokenizerRevision','qual-tokenizer-v1','tokenCountEvidenceDigest',v_token_evidence_digest,'inputArtifacts','[]'::jsonb,'outputSchemaDigest',null,
    'outputSchemaValidatorRevision',null,'allowedOutputBytes',1024,'allowedOutputTokens',100,
    'deadlineUtc',v_finish+interval '1 hour','createdAtUtc',v_finish-interval '3 seconds');
  v_proof_bytes:=convert_to(v_proof::text,'UTF8');
  v_proof_digest:=encode(extensions.digest(v_proof_bytes,'sha256'),'hex');
  v_estimate_core:=jsonb_build_object('schemaVersion',1,'status','bounded_estimate_within_route_reservation',
    'assurance','content_free_provider_usage_x_pinned_tariff_bounds','attemptId',v_attempt,
    'routeBindingDigest',v_binding_digest,'costEnvelopeDigest',v_cost_envelope,
    'providerUsageDigest',v_usage_digest,'usageDigest',v_usage_digest,
    'measuredAtUtc',to_char(v_finish at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'reservationUpperMicros','10000','estimate',jsonb_build_object('ok',true,'schemaVersion',1,
      'status','bounded_estimate','tariffId',v_tariff,'tariffDigest',v_tariff_digest,
      'chargeRulesDigest',v_rules_digest,'deploymentRevisionId',v_deployment,
      'billingRouteDigest',repeat('9',64),'measuredAtUtc',to_char(v_finish at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'usageDigest',v_usage_digest,'currency','USD','lowerMicros','0','upperMicros','10000',
      'components',jsonb_build_array(jsonb_build_object('usageUnit','input_token','sku',null,
        'scope','request','treatment','included_in','includedInCategory','input_tokens','quantity','3',
        'lowerMicros','0','upperMicros','10000','evidenceObservationIds',jsonb_build_array('qual-usage')))));
  v_estimate_bytes:=convert_to(v_estimate_core::text,'UTF8');
  v_estimate_digest:=encode(extensions.digest(v_estimate_bytes,'sha256'),'hex');
  v_estimate:=v_estimate_core||jsonb_build_object('digest',v_estimate_digest);
  set local session_replication_role=origin;

  perform set_config('noitra.qual_workspace_id',v_workspace::text,true);
  perform set_config('noitra.qual_run_id',v_run::text,true);
  perform set_config('noitra.qual_lane_id',v_lane::text,true);
  perform set_config('noitra.qual_job_id',v_job::text,true);
  perform set_config('noitra.qual_worker_id',v_worker::text,true);
  perform set_config('noitra.qual_attempt_id',v_attempt::text,true);
  perform set_config('noitra.qual_fence','7',true);
  perform set_config('noitra.qual_permit_id',v_permit::text,true);
  perform set_config('noitra.qual_binding_id',v_binding::text,true);
  perform set_config('noitra.qual_binding_digest',v_binding_digest,true);
  perform set_config('noitra.qual_proof_body',v_proof::text,true);
  perform set_config('noitra.qual_proof_digest',v_proof_digest,true);
  perform set_config('noitra.qual_token_evidence',v_token_evidence::text,true);
  perform set_config('noitra.qual_token_evidence_digest',v_token_evidence_digest,true);
  perform set_config('noitra.qual_payload_digest',v_payload_digest,true);
  perform set_config('noitra.qual_finish',v_finish::text,true);
  perform set_config('noitra.qual_issued',v_issued::text,true);
  perform set_config('noitra.qual_consumed',v_consumed::text,true);
  perform set_config('noitra.qual_expires',v_expires::text,true);
  perform set_config('noitra.qual_estimate_core',v_estimate_core::text,true);
  perform set_config('noitra.qual_cost_envelope',v_cost_envelope,true);
  perform set_config('noitra.qual_usage_digest',v_usage_digest,true);
  perform set_config('noitra.qual_tariff_id',v_tariff::text,true);
  perform set_config('noitra.qual_tariff_digest',v_tariff_digest,true);
  perform set_config('noitra.qual_rules_digest',v_rules_digest,true);
end
$$;

set local role noitra_rpc_owner;
do $$
declare
  v_workspace uuid:=current_setting('noitra.qual_workspace_id')::uuid;
  v_job uuid:=current_setting('noitra.qual_job_id')::uuid;
  v_worker uuid:=current_setting('noitra.qual_worker_id')::uuid;
  v_attempt uuid:=current_setting('noitra.qual_attempt_id')::uuid;
  v_fence bigint:=current_setting('noitra.qual_fence')::bigint;
  v_run uuid:=current_setting('noitra.qual_run_id')::uuid;
  v_lane uuid:=current_setting('noitra.qual_lane_id')::uuid;
  v_binding uuid:=current_setting('noitra.qual_binding_id')::uuid;
  v_permit uuid:=current_setting('noitra.qual_permit_id')::uuid;
  v_binding_digest text:=current_setting('noitra.qual_binding_digest');
  v_proof jsonb:=current_setting('noitra.qual_proof_body')::jsonb;
  v_proof_bytes bytea;
  v_proof_digest text:=current_setting('noitra.qual_proof_digest');
  v_token_evidence jsonb:=current_setting('noitra.qual_token_evidence')::jsonb;
  v_token_evidence_bytes bytea;
  v_token_evidence_digest text:=current_setting('noitra.qual_token_evidence_digest');
  v_payload_digest text:=current_setting('noitra.qual_payload_digest');
  v_finish timestamptz:=current_setting('noitra.qual_finish')::timestamptz;
  v_issued timestamptz:=current_setting('noitra.qual_issued')::timestamptz;
  v_consumed timestamptz:=current_setting('noitra.qual_consumed')::timestamptz;
  v_expires timestamptz:=current_setting('noitra.qual_expires')::timestamptz;
  v_estimate_core jsonb:=current_setting('noitra.qual_estimate_core')::jsonb;
  v_estimate_bytes bytea;
  v_estimate_digest text;
  v_estimate jsonb;
  v_cost_envelope text:=current_setting('noitra.qual_cost_envelope');
  v_usage_digest text:=current_setting('noitra.qual_usage_digest');
  v_tariff uuid:=current_setting('noitra.qual_tariff_id')::uuid;
  v_tariff_digest text:=current_setting('noitra.qual_tariff_digest');
  v_rules_digest text:=current_setting('noitra.qual_rules_digest');
  v_first jsonb; v_replay jsonb;
  v_alloc record; v_expected bigint;
  v_receipts integer; v_events integer; v_movements integer;
begin
  v_proof_bytes:=convert_to(v_proof::text,'UTF8');
  v_token_evidence_bytes:=convert_to(v_token_evidence::text,'UTF8');
  insert into private.execution_attempts(workspace_id,attempt_id,run_id,lane_id,route_binding_id,
    route_binding_digest,stage_generation,node_id,attempt_ordinal,worker_id,lease_fence,
    dispatch_state,content_state,settlement_state,request_proof_body,canonical_proof_body,
    request_proof_digest,request_payload_digest,request_payload_bytes,deadline_at,created_at,updated_at,finished_at,
    token_count_evidence_body,canonical_token_count_evidence,token_count_evidence_digest)
  values(v_workspace,v_attempt,v_run,v_lane,v_binding,v_binding_digest,1,'qual-settle-node',1,v_worker,v_fence,
    'send_permitted','none','reserved',v_proof,v_proof_bytes,v_proof_digest,v_payload_digest,1,
    (v_proof->>'deadlineUtc')::timestamptz,v_finish-interval '3 seconds',v_finish,null,
    v_token_evidence,v_token_evidence_bytes,v_token_evidence_digest);
  insert into private.execution_send_permits(workspace_id,permit_id,attempt_id,run_id,lane_id,
    route_binding_id,stage_generation,node_id,attempt_ordinal,worker_id,lease_fence,request_proof_digest,
    route_binding_digest,state,issued_at,expires_at,consumed_at)
  values(v_workspace,v_permit,v_attempt,v_run,v_lane,v_binding,1,'qual-settle-node',1,v_worker,v_fence,
    v_proof_digest,v_binding_digest,'consumed',v_issued,v_expires,v_consumed);
  v_estimate_bytes:=convert_to(v_estimate_core::text,'UTF8');
  v_estimate_digest:=encode(extensions.digest(v_estimate_bytes,'sha256'),'hex');
  v_estimate:=v_estimate_core||jsonb_build_object('digest',v_estimate_digest);
  insert into private.execution_usage_cost_estimates(workspace_id,attempt_id,execution_job_id,worker_id,
    lease_fence,route_binding_id,route_binding_digest,node_id,request_proof_digest,cost_envelope_digest,
    provider_usage_digest,tariff_revision_id,tariff_digest,charge_rules_digest,estimate_digest,
    estimate_receipt,canonical_estimate_body,measured_at)
  values(v_workspace,v_attempt,v_job,v_worker,v_fence,v_binding,v_binding_digest,'qual-settle-node',v_proof_digest,
    v_cost_envelope,v_usage_digest,v_tariff,v_tariff_digest,v_rules_digest,v_estimate_digest,
    v_estimate,v_estimate_bytes,v_finish);
  for v_alloc in select h.allocation_id,h.upper_units,h.resource_unit from public.route_hold_allocations h
    where h.workspace_id=v_workspace order by h.resource_unit loop
    perform private.move_route_allocation_units(v_workspace,v_alloc.allocation_id,
      'qual-attempt-allocated:'||v_alloc.allocation_id::text,'free_within_lane','allocated_to_nodes',
      v_alloc.upper_units,null);
    perform private.move_route_allocation_units(v_workspace,v_alloc.allocation_id,
      'qual-attempt-inflight:'||v_alloc.allocation_id::text,'allocated_to_nodes','attempt_in_flight',
      v_alloc.upper_units,repeat('a',64));
  end loop;
end
$$;
reset role;

-- Expire the leased worker after its send permit was consumed. The reaper must
-- keep the full exposure held and move each allocation to retained_unknown.
select set_config('noitra.qual_lease_until',(clock_timestamp()-interval '1 second')::text,true);
update private.execution_node_jobs
   set lease_until = current_setting('noitra.qual_lease_until')::timestamptz
 where workspace_id = current_setting('noitra.qual_workspace_id')::uuid
   and execution_job_id = current_setting('noitra.qual_job_id')::uuid;
set local role noitra_rpc_owner;
do $$
declare
  v_workspace uuid := current_setting('noitra.qual_workspace_id')::uuid;
  v_job uuid := current_setting('noitra.qual_job_id')::uuid;
  v_worker uuid := current_setting('noitra.qual_worker_id')::uuid;
  v_attempt uuid := current_setting('noitra.qual_attempt_id')::uuid;
  v_fence bigint := current_setting('noitra.qual_fence')::bigint;
  v_count integer;
  v_reconciled integer;
begin
  v_count := private.recover_expired_execution_node_job(10);
  if v_count <> 1 then raise exception 'EXPIRED_WORKER_REAPER_COUNT_MISMATCH'; end if;
  v_count := private.recover_expired_execution_node_job(10);
  if v_count <> 0 then raise exception 'EXPIRED_WORKER_REAPER_REPLAY_NOT_IDEMPOTENT'; end if;
  begin
    perform private.publish_work_byok_raw_answer(v_worker,v_workspace,v_job,v_fence,v_attempt,
      'This synthetic output must remain unpublished.');
    raise exception 'EXPIRED_UNKNOWN_ATTEMPT_WAS_PUBLISHED';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'LEASE_LOST' then raise; end if;
  end;
  v_reconciled := private.reconcile_expired_execution_attempt_allocations_v1(
    v_workspace,v_job,
    current_setting('noitra.qual_binding_id')::uuid,
    current_setting('noitra.qual_run_id')::uuid,
    current_setting('noitra.qual_lane_id')::uuid,
    1,'qual-settle-node',v_worker,v_fence,
    current_setting('noitra.qual_lease_until')::timestamptz);
  if v_reconciled <> 1 then raise exception 'EXPIRED_ATTEMPT_RECONCILIATION_REPLAY_MISMATCH'; end if;
  if not exists(select 1 from private.execution_node_jobs where workspace_id=v_workspace
       and execution_job_id=v_job and state='recovery_required' and lease_owner is null
       and lease_until is null and reason_code='WORKER_LEASE_EXPIRED')
     or not exists(select 1 from private.execution_attempts where workspace_id=v_workspace
       and attempt_id=v_attempt and dispatch_state='unknown' and settlement_state='pending'
       and reason_code='WORKER_LEASE_EXPIRED_AFTER_SEND' and finished_at is not null)
     or (select count(*) from private.execution_attempt_resource_settlements
       where workspace_id=v_workspace and attempt_id=v_attempt) <> 0
     or (select count(*) from private.execution_node_job_events where workspace_id=v_workspace
       and execution_job_id=v_job and event_type='recovery_required'
       and reason_code='WORKER_LEASE_EXPIRED') <> 1
     or (select count(*) from private.execution_attempt_events where workspace_id=v_workspace
       and attempt_id=v_attempt and event_type='settlement_updated'
       and reason_code='PROVIDER_EXPOSURE_RETAINED_UNKNOWN') <> 1
     or (select count(*) from public.route_bound_node_allocations a
       join public.route_hold_allocations h on h.workspace_id=a.workspace_id
         and h.allocation_id=a.allocation_id and h.resource_unit=a.resource_unit
       join public.route_allocation_movements m on m.workspace_id=a.workspace_id
         and m.allocation_id=a.allocation_id
         and m.idempotency_key='provider-unknown:'||v_attempt::text||':'||a.allocation_id::text
         and m.from_bucket='attempt_in_flight' and m.to_bucket='retained_unknown'
         and m.units=a.upper_units and m.evidence_digest is not null
       where a.workspace_id=v_workspace and a.node_id='qual-settle-node') <> 4
     or (select coalesce(sum(held_units),0) from public.budget_accounts where workspace_id=v_workspace) <> 12006
     or (select count(*) from public.reservations where workspace_id=v_workspace and state='held') <> 4
     or (select count(*) from private.execution_lane_reservation_settlements where workspace_id=v_workspace) <> 0
     or exists(select 1 from public.lane_results where workspace_id=v_workspace
       and run_id=current_setting('noitra.qual_run_id')::uuid)
     or (select status from public.runs where workspace_id=v_workspace
       and id=current_setting('noitra.qual_run_id')::uuid) <> 'incomplete'
     or (select status from public.run_lanes where workspace_id=v_workspace
       and id=current_setting('noitra.qual_lane_id')::uuid) <> 'failed' then
    raise exception 'EXPIRED_EXECUTION_UNKNOWN_EXPOSURE_RECOVERY_MISMATCH';
  end if;
end
$$;
reset role;
rollback;
select 'ROLLBACK_ONLY_EXPIRED_EXECUTION_UNKNOWN_EXPOSURE_RETAINED_PUBLICATION_DENIED_PASSED' as qualification_result;


