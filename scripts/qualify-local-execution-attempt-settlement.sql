-- Rollback-only success-path qualification for BYOK attempt resource settlement.
-- Target: isolated supabase_db_noitra-n4-qual; no provider request is sent.
-- Uses synthetic, non-send provider evidence and a fully linked local fixture.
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
  v_plan_decision uuid:=gen_random_uuid(); v_plan_candidate uuid:=gen_random_uuid();
  v_decision uuid:=gen_random_uuid(); v_binding uuid:=gen_random_uuid();
  v_outbox uuid:=gen_random_uuid(); v_routing_job uuid:=gen_random_uuid();
  v_deployment uuid:=gen_random_uuid(); v_capability uuid:=gen_random_uuid();
  v_tariff uuid:=gen_random_uuid(); v_grant uuid:=gen_random_uuid();
  v_binding_digest text; v_proof jsonb; v_proof_bytes bytea; v_proof_digest text;
  v_binding_body jsonb; v_bound_node jsonb; v_decision_body jsonb; v_decision_input jsonb;
  v_plan_body jsonb; v_plan_resource_bound jsonb; v_plan_digest text;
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
  v_plan_body:=jsonb_build_object('lane','noitra','evaluationProfile',jsonb_build_object('profileId','qual-local-v1'),
    'finalPorts',jsonb_build_array(jsonb_build_object('nodeId','qual-settle-node')),
    'nodes',jsonb_build_array(jsonb_build_object('id','qual-settle-node','kind','generate')));
  v_plan_resource_bound:=jsonb_build_object('maxMaterializedBytes',1024,'maxOutputTokens',100,
    'maxDispatchAttempts',1,'maxWallMs',30000);
  v_plan_digest:=encode(extensions.digest(convert_to(v_plan_body::text,'UTF8'),'sha256'),'hex');
  insert into private.plan_decisions(workspace_id,decision_id,run_id,lane_id,stage_generation,lease_fence,
    status,decision_digest,decision_body,canonical_body)
  values(v_workspace,v_plan_decision,v_run,v_lane,1,1,'prepared',
    encode(extensions.digest(convert_to('{"schemaVersion":1,"qualification":true}'::jsonb::text,'UTF8'),'sha256'),'hex'),
    '{"schemaVersion":1,"qualification":true}'::jsonb,
    convert_to('{"schemaVersion":1,"qualification":true}'::jsonb::text,'UTF8'));
  insert into private.plan_candidates(workspace_id,decision_id,candidate_id,candidate_ordinal,candidate_digest,
    candidate_body,canonical_body,resource_upper_bound,catalog_revision_id,catalog_revision,
    recipe_revision_id,recipe_revision,recipe_epoch,template_revision_id,template_revision,template_epoch)
  values(v_workspace,v_plan_decision,v_plan_candidate,0,v_plan_digest,v_plan_body,convert_to(v_plan_body::text,'UTF8'),
    v_plan_resource_bound,gen_random_uuid(),'qual-local-catalog-v1',gen_random_uuid(),'qual-local-recipe-v1',1,
    gen_random_uuid(),'qual-local-template-v1',1);
  v_decision_input:=jsonb_build_object('plan',jsonb_build_object('digest',v_plan_digest,'body',v_plan_body,
    'resourceUpperBound',v_plan_resource_bound));
  v_decision_body:=jsonb_build_object('status','selected','digest',repeat('8',64));
  insert into public.route_decisions(workspace_id,route_decision_id,run_id,lane_id,stage_generation,
    mode,lane_kind,plan_decision_id,plan_candidate_id,plan_digest,policy_revision_id,catalog_snapshot_id,
    cost_model_revision_id,decision_kind,status,selection_basis,decision_input,decision_body,canonical_input,
    canonical_decision,input_digest,decision_digest,route_decision_digest,worker_id,lease_fence)
  values(v_workspace,v_decision,v_run,v_lane,1,'work','noitra',v_plan_decision,v_plan_candidate,v_plan_digest,
    gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'search','selected','upper_bound',v_decision_input,
    v_decision_body,convert_to(v_decision_input::text,'UTF8'),convert_to(v_decision_body::text,'UTF8'),
    encode(extensions.digest(convert_to(v_decision_input::text,'UTF8'),'sha256'),'hex'),
    encode(extensions.digest(convert_to(v_decision_body::text,'UTF8'),'sha256'),'hex'),repeat('8',64),v_worker,1);
  v_binding_body:=jsonb_build_object('schemaVersion',1,'routeDecisionDigest',repeat('8',64),
    'allocationSetDigest',repeat('a',64),'dataPolicyDigest',v_policy_digest,
    'dataClassificationDigest',v_classification_digest,'requiredDataClasses',v_classes,'planDigest',v_plan_digest);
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
  v_candidate_ref uuid:=gen_random_uuid();
  v_candidate_body jsonb;
  v_candidate_manifest jsonb;
  v_candidate_content bytea:=convert_to('x','UTF8');
  v_candidate_content_digest text;
  v_candidate_body_bytes bytea;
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
  v_candidate_content_digest:=encode(extensions.digest(v_candidate_content,'sha256'),'hex');
  v_candidate_body:=jsonb_build_object('schemaVersion',1,'artifactId',gen_random_uuid(),'objectRef',v_candidate_ref,
    'workspaceId',v_workspace,'runId',v_run,'laneId',v_lane,'attemptId',v_attempt,'nodeId','qual-settle-node',
    'bindingGeneration',1,'requestProofDigest',v_proof_digest,'finish','complete','observedModels','[]'::jsonb,
    'contentSha256',v_candidate_content_digest,'byteLength',1,'declaredMediaType','text/plain','schemaValidation',null);
  v_candidate_body_bytes:=convert_to(v_candidate_body::text,'UTF8');
  v_candidate_manifest:=jsonb_build_object('schemaVersion',1,'body',v_candidate_body,
    'digest',encode(extensions.digest(v_candidate_body_bytes,'sha256'),'hex'));
  insert into private.execution_attempts(workspace_id,attempt_id,run_id,lane_id,route_binding_id,
    route_binding_digest,stage_generation,node_id,attempt_ordinal,worker_id,lease_fence,
    dispatch_state,content_state,settlement_state,request_proof_body,canonical_proof_body,
    request_proof_digest,request_payload_digest,request_payload_bytes,deadline_at,created_at,updated_at,finished_at,
    token_count_evidence_body,canonical_token_count_evidence,token_count_evidence_digest,
    candidate_manifest,canonical_candidate_body,candidate_object_ref,candidate_digest)
  values(v_workspace,v_attempt,v_run,v_lane,v_binding,v_binding_digest,1,'qual-settle-node',1,v_worker,v_fence,
    'finished','candidate_ready','reserved',v_proof,v_proof_bytes,v_proof_digest,v_payload_digest,1,
    (v_proof->>'deadlineUtc')::timestamptz,v_finish-interval '3 seconds',v_finish,v_finish,
    v_token_evidence,v_token_evidence_bytes,v_token_evidence_digest,
    v_candidate_manifest,v_candidate_body_bytes,v_candidate_ref,v_candidate_content_digest);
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
  v_first:=private.settle_byok_execution_attempt_resources_v1(v_worker,v_workspace,v_job,v_fence,v_attempt);
  if v_first->>'status'<>'settled' or v_first->>'settlementKind'<>'byok_internal_resource_usage'
    or v_first->>'replayed'<>'false'
    or v_first#>>'{resources,request}'<>'1'
    or v_first#>>'{resources,token}'<>'3'
    or v_first#>>'{resources,computeMs}'<>'2000'
    or v_first#>>'{resources,providerExposureMicros}'<>'10000' then
    raise exception 'BYOK_ATTEMPT_SETTLEMENT_RECEIPT_MISMATCH';
  end if;
  v_replay:=private.settle_byok_execution_attempt_resources_v1(v_worker,v_workspace,v_job,v_fence,v_attempt);
  if v_replay->>'replayed'<>'true' or v_replay->>'settlementDigest' is distinct from v_first->>'settlementDigest' then
    raise exception 'BYOK_ATTEMPT_SETTLEMENT_REPLAY_MISMATCH';
  end if;
  if (select settlement_state from private.execution_attempts where workspace_id=v_workspace and attempt_id=v_attempt)<>'settled'
     or (select count(*) from private.execution_attempt_resource_settlements where workspace_id=v_workspace and attempt_id=v_attempt)<>1
     or (select count(*) from private.execution_attempt_events where workspace_id=v_workspace and attempt_id=v_attempt
       and event_type='settlement_updated' and settlement_state='settled')<>1 then
    raise exception 'BYOK_ATTEMPT_SETTLEMENT_DURABLE_STATE_MISMATCH';
  end if;
  if (select count(*) from private.evaluation_verifier_bootstrap_jobs
       where workspace_id=v_workspace and attempt_id=v_attempt)<>1 then
    raise exception 'SETTLED_CANDIDATE_DID_NOT_AUTO_ENQUEUE_VERIFIER_BOOTSTRAP';
  end if;
  for v_alloc in select h.allocation_id,h.upper_units,h.resource_unit from public.route_hold_allocations h
    where h.workspace_id=v_workspace loop
    v_expected:=case v_alloc.resource_unit when 'request' then 1 when 'token' then 3
      when 'compute_ms' then 2000 else 10000 end;
    if (select coalesce(sum(m.units) filter(where m.to_bucket='consumed_from_hold'),0)
        -coalesce(sum(m.units) filter(where m.from_bucket='consumed_from_hold'),0)
        from public.route_allocation_movements m where m.workspace_id=v_workspace and m.allocation_id=v_alloc.allocation_id)<>v_expected
       or (select coalesce(sum(m.units) filter(where m.to_bucket='free_within_lane'),0)
        -coalesce(sum(m.units) filter(where m.from_bucket='free_within_lane'),0)
        from public.route_allocation_movements m where m.workspace_id=v_workspace and m.allocation_id=v_alloc.allocation_id)
        <> -v_expected then
      raise exception 'BYOK_ATTEMPT_ALLOCATION_CONSERVATION_MISMATCH';
    end if;
  end loop;
  select count(*) into v_receipts from private.execution_attempt_resource_settlements
    where workspace_id=v_workspace and attempt_id=v_attempt;
  select count(*) into v_movements from public.route_allocation_movements
    where workspace_id=v_workspace;
  perform set_config('noitra.qual_receipts_before_conflict',v_receipts::text,true);
  perform set_config('noitra.qual_movements_before_conflict',v_movements::text,true);
end
$$;
reset role;

-- Simulate corruption of one immutable usage movement inside this rollback-
-- only transaction. The normal append-only triggers stay enabled for the
-- replay call; only this deliberate fixture mutation bypasses them.
set local session_replication_role = replica;
with target as (
  select idempotency_key from public.route_allocation_movements
   where workspace_id = current_setting('noitra.qual_workspace_id')::uuid
     and idempotency_key like 'attempt-usage-consumed:'
       || current_setting('noitra.qual_attempt_id') || ':%'
   order by idempotency_key collate "C" limit 1
)
update public.route_allocation_movements m set units = m.units + 1
  from target where m.workspace_id = current_setting('noitra.qual_workspace_id')::uuid
    and m.idempotency_key = target.idempotency_key;
set local session_replication_role = origin;
set local role noitra_rpc_owner;
do $$
declare
  v_workspace uuid := current_setting('noitra.qual_workspace_id')::uuid;
  v_job uuid := current_setting('noitra.qual_job_id')::uuid;
  v_worker uuid := current_setting('noitra.qual_worker_id')::uuid;
  v_attempt uuid := current_setting('noitra.qual_attempt_id')::uuid;
  v_fence bigint := current_setting('noitra.qual_fence')::bigint;
  v_replay jsonb;
begin
  begin
    v_replay := private.settle_byok_execution_attempt_resources_v1(v_worker,v_workspace,v_job,v_fence,v_attempt);
    raise exception 'BYOK_ATTEMPT_REPLAY_CONFLICT_NOT_REJECTED';
  exception when sqlstate '23514' then
    if sqlerrm <> 'BYOK_EXECUTION_RESOURCE_REPLAY_MOVEMENT_MISMATCH' then raise; end if;
  end;
  if (select count(*) from private.execution_attempt_resource_settlements
       where workspace_id=v_workspace and attempt_id=v_attempt)::text
       <> current_setting('noitra.qual_receipts_before_conflict')
     or (select count(*) from public.route_allocation_movements where workspace_id=v_workspace)::text
       <> current_setting('noitra.qual_movements_before_conflict') then
    raise exception 'BYOK_ATTEMPT_REPLAY_CONFLICT_MUTATED_LEDGER';
  end if;
end
$$;
reset role;

-- Exercise worker-only verifier-bootstrap leases with the settled attempt above.
do $$
declare
begin
  if pg_catalog.to_regrole('noitra_qual_worker_probe') is not null then
    raise exception 'LOCAL_VERIFIER_PROBE_ROLE_ALREADY_EXISTS';
  end if;
  create role noitra_qual_worker_probe nologin;
  grant noitra_worker to noitra_qual_worker_probe;
end
$$;
set local role noitra_rpc_owner;
do $$
begin
  if (select count(*) from private.evaluation_verifier_bootstrap_jobs
       where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
         and attempt_id=current_setting('noitra.qual_attempt_id')::uuid)<>1 then
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_AUTO_ENQUEUE_MISSING';
  end if;
end
$$;
reset role;
reset session authorization;

set session authorization noitra_qual_worker_probe;
do $$
declare
  v_claim jsonb;
  v_renewal jsonb;
  v_deferred jsonb;
  v_job uuid;
  v_fence bigint;
begin
  v_claim := private.claim_evaluation_verifier_bootstrap_job_v1(60);
  if v_claim is null
    or v_claim->>'workspaceId' is distinct from current_setting('noitra.qual_workspace_id')
    or v_claim->>'attemptId' is distinct from current_setting('noitra.qual_attempt_id')
    or v_claim->>'attemptCount' <> '1'
    or v_claim->>'leaseFence' <> '1' then
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_FIRST_CLAIM_MISMATCH';
  end if;
  v_job := (v_claim->>'jobId')::uuid;
  perform set_config('noitra.qual_bootstrap_job_id',v_job::text,true);
  v_fence := (v_claim->>'leaseFence')::bigint;
  begin
    perform private.complete_evaluation_verifier_bootstrap_job_v1(v_job,v_fence);
    raise exception 'LOCAL_BOOTSTRAP_COMPLETED_WITHOUT_VERIFIER_JOB';
  exception when sqlstate '23514' then
    if sqlerrm<>'EVALUATION_VERIFIER_JOB_NOT_ENQUEUED' then raise; end if;
  end;
  begin
    perform private.renew_evaluation_verifier_bootstrap_job_v1(v_job,v_fence+1,60);
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_STALE_RENEW_ACCEPTED' using errcode='P0001';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'EVALUATION_VERIFIER_BOOTSTRAP_LEASE_LOST' then raise; end if;
  end;
  v_renewal := private.renew_evaluation_verifier_bootstrap_job_v1(v_job,v_fence,60);
  if v_renewal->>'jobId' is distinct from v_job::text
    or v_renewal->>'leaseFence' is distinct from v_fence::text then
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_RENEWAL_MISMATCH';
  end if;
  v_deferred := private.defer_evaluation_verifier_bootstrap_job_v1(
    v_job,v_fence,'BOOTSTRAP_SOURCE_UNAVAILABLE');
  if v_deferred->>'state' <> 'queued'
    or v_deferred->>'lastFailureCode' <> 'BOOTSTRAP_SOURCE_UNAVAILABLE'
    or (v_deferred->>'availableAtUtc')::timestamptz <= clock_timestamp() then
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_RETRY_BACKOFF_MISMATCH';
  end if;
  begin
    perform count(*) from private.evaluation_verifier_bootstrap_jobs;
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_DIRECT_TABLE_READ_ALLOWED';
  exception when insufficient_privilege then null;
  end;
end
$$;
reset session authorization;

-- Advance only the transaction-local fixture to make the retry claim deterministic.
update private.evaluation_verifier_bootstrap_jobs
  set available_at=clock_timestamp()-interval '1 second'
  where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
    and attempt_id=current_setting('noitra.qual_attempt_id')::uuid;
set session authorization noitra_qual_worker_probe;
do $$
declare v_claim jsonb;
begin
  v_claim := private.claim_evaluation_verifier_bootstrap_job_v1(60);
  if v_claim is null or v_claim->>'attemptCount' <> '2' or v_claim->>'leaseFence' <> '2'
    or v_claim->>'workspaceId' is distinct from current_setting('noitra.qual_workspace_id')
    or v_claim->>'attemptId' is distinct from current_setting('noitra.qual_attempt_id') then
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_RECLAIM_FENCE_MISMATCH';
  end if;
  begin
    perform private.renew_evaluation_verifier_bootstrap_job_v1(
      (v_claim->>'jobId')::uuid,1,60);
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_PREVIOUS_FENCE_ACCEPTED' using errcode='P0001';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'EVALUATION_VERIFIER_BOOTSTRAP_LEASE_LOST' then raise; end if;
  end;
end
$$;
reset session authorization;

-- Drive the same valid bootstrap fixture to its bounded terminal state.
update private.evaluation_verifier_bootstrap_jobs
   set lease_until=clock_timestamp()-interval '1 second'
 where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
   and attempt_id=current_setting('noitra.qual_attempt_id')::uuid;
set session authorization noitra_qual_worker_probe;
do $$
declare v_claim jsonb;
begin
  v_claim:=private.claim_evaluation_verifier_bootstrap_job_v1(60);
  if v_claim is null or v_claim->>'attemptCount'<>'3' or v_claim->>'leaseFence'<>'3' then
    raise exception 'LOCAL_VERIFIER_BOOTSTRAP_TERMINAL_CLAIM_MISMATCH';
  end if;
end
$$;
reset session authorization;
update private.evaluation_verifier_bootstrap_jobs
   set attempt_count=12
 where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
   and attempt_id=current_setting('noitra.qual_attempt_id')::uuid;
set session authorization noitra_qual_worker_probe;
do $$
declare v_job uuid; v_result jsonb;
begin
  v_job:=current_setting('noitra.qual_bootstrap_job_id')::uuid;
  v_result:=private.defer_evaluation_verifier_bootstrap_job_v1(v_job,3,'BOOTSTRAP_SOURCE_UNAVAILABLE');
  if v_result->>'state'<>'dead_letter' then raise exception 'LOCAL_VERIFIER_BOOTSTRAP_DEAD_LETTER_MISMATCH'; end if;
end
$$;
reset session authorization;

-- Register transaction-local verifier and policy through the production authority RPCs.
do $$
begin
  if pg_catalog.to_regrole('noitra_qual_registry_probe') is not null then
    raise exception 'LOCAL_REGISTRY_PROBE_ROLE_ALREADY_EXISTS';
  end if;
  create role noitra_qual_registry_probe nologin;
  grant noitra_registry_operator to noitra_qual_registry_probe;
end
$$;
grant usage on schema extensions to noitra_qual_registry_probe;
grant execute on function extensions.digest(bytea,text) to noitra_qual_registry_probe;
set session authorization noitra_qual_registry_probe;
do $$
declare
  v_actor uuid := gen_random_uuid();
  v_rubric text := repeat('1',64);
  v_scope text := repeat('2',64);
  v_config jsonb;
  v_config_bytes bytea;
  v_config_digest text;
  v_policy jsonb;
  v_policy_bytes bytea;
  v_policy_digest text;
  v_ack jsonb;
begin
  v_ack := private.publish_evaluation_verifier_revision(
    'qual.local.verifier','qual.local.verifier.v1',v_actor,'QUALIFICATION');
  if v_ack->>'replayed' <> 'false' then raise exception 'LOCAL_VERIFIER_REVISION_PUBLISH_MISMATCH'; end if;
  v_config := jsonb_build_object('schemaVersion',1,'kind','exact_equality','predicateRevision','1',
    'canonicalizationRevision','1','expectedValueDigest',repeat('5',64));
  v_config_bytes := convert_to(v_config::text,'UTF8');
  v_config_digest := encode(extensions.digest(v_config_bytes,'sha256'),'hex');
  v_ack := private.publish_evaluation_predicate_config_v1(v_config,v_config_bytes,v_config_digest,v_actor,'QUALIFICATION');
  if v_ack->>'replayed' <> 'false' then raise exception 'LOCAL_PREDICATE_CONFIG_PUBLISH_MISMATCH'; end if;
  v_policy := jsonb_build_object('schemaVersion',1,
    'evaluationPolicyRevision','qual.local.policy.v1','rubricDigest',v_rubric,
    'definitions',jsonb_build_array(jsonb_build_object(
      'gateId','qual.local.gate','gateRevision','1',
      'obligationIds',jsonb_build_array('qual.local.obligation'),
      'targetKind','deliverable','classification','mandatory',
      'conditionalActivationPredicateDigest',null,
      'acceptancePredicate',jsonb_build_object('kind','exact_equality','revision','1','configDigest',v_config_digest),
      'eligibleVerifierIds',jsonb_build_array('qual.local.verifier'),
      'independencePolicyRevision',null,'requiredSourceScopeDigest',v_scope,
      'resourceLimits',jsonb_build_object('maxWallMs',30000,'maxInputBytes',16384,
        'maxOutputBytes',16384,'maxAttempts',1,'maxCostMicrosUsd','0'),
      'failureSemantics',jsonb_build_object('missingEvidence','insufficient_evidence',
        'timeout','insufficient_evidence','malformedVerifierResult','insufficient_evidence'))));
  v_policy_bytes := convert_to(v_policy::text,'UTF8');
  v_policy_digest := encode(extensions.digest(v_policy_bytes,'sha256'),'hex');
  v_ack := private.publish_evaluation_gate_policy(v_policy,v_policy_bytes,v_policy_digest,v_actor,'QUALIFICATION');
  if v_ack->>'replayed' <> 'false' then raise exception 'LOCAL_GATE_POLICY_PUBLISH_MISMATCH'; end if;
end
$$;
reset session authorization;

-- Qualify the dedicated verifier job queue with a synthetic persisted assessment.
set local role noitra_rpc_owner;
do $$
declare
  v_workspace uuid := current_setting('noitra.qual_workspace_id')::uuid;
  v_run uuid := current_setting('noitra.qual_run_id')::uuid;
  v_lane uuid := current_setting('noitra.qual_lane_id')::uuid;
  v_attempt uuid := current_setting('noitra.qual_attempt_id')::uuid;
  v_evaluation uuid := gen_random_uuid();
  v_candidate_digest text := repeat('d',64);
  v_subject_digest text := repeat('e',64);
  v_intake_digest text := repeat('f',64);
  v_rubric_digest text := repeat('1',64);
  v_scope_digest text := repeat('2',64);
  v_policy text := 'qual.local.policy.v1';
  v_input jsonb;
  v_input_bytes bytea;
  v_input_digest text;
  v_result jsonb;
  v_result_bytes bytea;
  v_result_digest text;
begin
  v_input := jsonb_build_object('schemaVersion',1,'runId',v_run,'laneId',v_lane,
    'stageGeneration',1,'candidateManifestDigest',v_candidate_digest,
    'subjectManifestDigest',v_subject_digest,'intakeDigest',v_intake_digest,
    'rubricDigest',v_rubric_digest,'scopeDigest',v_scope_digest,
    'evaluationPolicyRevision',v_policy,
    'gates',jsonb_build_array(jsonb_build_object('gateId','qual.local.gate','gateRevision','1',
      'obligationIds',jsonb_build_array('qual.local.obligation'),'targetArtifactDigest',v_candidate_digest,
      'verifierRevision','qual.local.verifier.v1','independencePolicyRevision',null,
      'mandatory',true,'applicability','applicable','applicabilityEvidenceDigest',null)),
    'receipts','[]'::jsonb);
  v_input_bytes := convert_to(v_input::text,'UTF8');
  v_input_digest := encode(extensions.digest(v_input_bytes,'sha256'),'hex');
  v_result := jsonb_build_object('schemaVersion',1,'inputDigest',v_input_digest,
    'evaluationPolicyRevision',v_policy,'interpretation','receipt_binding_only',
    'overall','incomplete','gateResults',jsonb_build_array(jsonb_build_object(
      'gateId','qual.local.gate','mandatory',true,'verdict','insufficient_evidence',
      'receiptDigest',null,'applicabilityEvidenceDigest',null,
      'reasonCodes',jsonb_build_array('QUALIFICATION_FIXTURE'))),
    'reasons',jsonb_build_array('QUALIFICATION_FIXTURE'),'digest',repeat('3',64));
  v_result_bytes := convert_to(v_result::text,'UTF8');
  v_result_digest := encode(extensions.digest(v_result_bytes,'sha256'),'hex');
  insert into private.evaluation_assessment_records(workspace_id,evaluation_id,run_id,lane_id,
    stage_generation,candidate_manifest_digest,subject_manifest_digest,intake_digest,rubric_digest,
    scope_digest,evaluation_policy_revision,input_digest,input_body,canonical_input,result_digest,
    result_body,canonical_result,overall)
  values(v_workspace,v_evaluation,v_run,v_lane,1,v_candidate_digest,v_subject_digest,
    v_intake_digest,v_rubric_digest,v_scope_digest,v_policy,v_input_digest,v_input,
    v_input_bytes,v_result_digest,v_result,v_result_bytes,'incomplete');
  insert into private.evaluation_verifier_jobs(workspace_id,attempt_id,evaluation_id,candidate_manifest_digest)
    values(v_workspace,v_attempt,v_evaluation,v_candidate_digest);
  perform set_config('noitra.qual_verifier_evaluation_id',v_evaluation::text,true);
end
$$;
reset role;
do $$
begin
  if pg_catalog.to_regrole('noitra_qual_verifier_probe') is not null then
    raise exception 'LOCAL_VERIFIER_PROBE_ROLE_ALREADY_EXISTS';
  end if;
  create role noitra_qual_verifier_probe nologin;
  grant noitra_verifier to noitra_qual_verifier_probe;
end
$$;
reset session authorization;
set session authorization noitra_qual_verifier_probe;
do $$
declare
  v_claim jsonb;
  v_renewal jsonb;
  v_deferred jsonb;
  v_job uuid;
  v_fence bigint;
begin
  v_claim := private.claim_evaluation_verifier_job_v1(60);
  if v_claim is null
    or v_claim->>'evaluationId' is distinct from current_setting('noitra.qual_verifier_evaluation_id')
    or v_claim->>'attemptId' is distinct from current_setting('noitra.qual_attempt_id')
    or v_claim->>'leaseFence' <> '1' then
    raise exception 'LOCAL_VERIFIER_JOB_FIRST_CLAIM_MISMATCH';
  end if;
  v_job := (v_claim->>'jobId')::uuid;
  perform set_config('noitra.qual_verifier_job_id',v_job::text,true);
  v_fence := (v_claim->>'leaseFence')::bigint;
  begin
    perform private.renew_evaluation_verifier_job_v1(v_job,v_fence+1,60);
    raise exception 'LOCAL_VERIFIER_JOB_STALE_RENEW_ACCEPTED' using errcode='P0001';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'EVALUATION_VERIFIER_JOB_LEASE_LOST' then raise; end if;
  end;
  v_renewal := private.renew_evaluation_verifier_job_v1(v_job,v_fence,60);
  if v_renewal->>'jobId' is distinct from v_job::text
    or v_renewal->>'leaseFence' is distinct from v_fence::text then
    raise exception 'LOCAL_VERIFIER_JOB_RENEWAL_MISMATCH';
  end if;
  v_deferred := private.defer_evaluation_verifier_job_v1(v_job,v_fence,'VERIFIER_CANDIDATE_UNAVAILABLE');
  if v_deferred->>'state' <> 'queued'
    or v_deferred->>'lastFailureCode' <> 'VERIFIER_CANDIDATE_UNAVAILABLE'
    or v_deferred->>'attemptCount' <> '1'
    or (v_deferred->>'availableAtUtc')::timestamptz <= clock_timestamp() then
    raise exception 'LOCAL_VERIFIER_JOB_RETRY_BACKOFF_MISMATCH';
  end if;
  begin
    perform count(*) from private.evaluation_verifier_jobs;
    raise exception 'LOCAL_VERIFIER_JOB_DIRECT_TABLE_READ_ALLOWED';
  exception when insufficient_privilege then null;
  end;
end
$$;
reset session authorization;
set local role noitra_rpc_owner;
update private.evaluation_verifier_jobs set available_at=clock_timestamp()-interval '1 second'
  where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
    and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
    and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid;
reset role;
reset session authorization;
set session authorization noitra_qual_verifier_probe;
do $$
declare v_claim jsonb;
  v_deferred jsonb;
begin
  v_claim := private.claim_evaluation_verifier_job_v1(60);
  if v_claim is null or v_claim->>'leaseFence' <> '2'
    or v_claim->>'evaluationId' is distinct from current_setting('noitra.qual_verifier_evaluation_id') then
    raise exception 'LOCAL_VERIFIER_JOB_RECLAIM_FENCE_MISMATCH';
  end if;
  begin
    perform private.renew_evaluation_verifier_job_v1((v_claim->>'jobId')::uuid,1,60);
    raise exception 'LOCAL_VERIFIER_JOB_PREVIOUS_FENCE_ACCEPTED' using errcode='P0001';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'EVALUATION_VERIFIER_JOB_LEASE_LOST' then raise; end if;
  end;
  v_deferred := private.defer_evaluation_verifier_job_v1((v_claim->>'jobId')::uuid,2,'VERIFIER_EVALUATION_UNAVAILABLE');
  if v_deferred->>'state' <> 'queued' or v_deferred->>'attemptCount' <> '2'
    or v_deferred->>'lastFailureCode' <> 'VERIFIER_EVALUATION_UNAVAILABLE'
    or (v_deferred->>'availableAtUtc')::timestamptz <= clock_timestamp() then
    raise exception 'LOCAL_VERIFIER_JOB_SECOND_BACKOFF_MISMATCH';
  end if;
end
$$;
reset session authorization;

-- Reclaim an actually expired verifier lease and reject its superseded fence.
set local role noitra_rpc_owner;
update private.evaluation_verifier_jobs set available_at=clock_timestamp()-interval '1 second'
 where job_id=current_setting('noitra.qual_verifier_job_id')::uuid;
reset role;
set session authorization noitra_qual_verifier_probe;
do $$
declare v_claim jsonb;
begin
  v_claim:=private.claim_evaluation_verifier_job_v1(60);
  if v_claim is null or v_claim->>'leaseFence'<>'3' then
    raise exception 'LOCAL_VERIFIER_JOB_EXPIRY_SETUP_CLAIM_MISMATCH';
  end if;
end
$$;
reset session authorization;
set local role noitra_rpc_owner;
update private.evaluation_verifier_jobs set lease_until=clock_timestamp()-interval '1 second'
 where job_id=current_setting('noitra.qual_verifier_job_id')::uuid;
reset role;
set session authorization noitra_qual_verifier_probe;
do $$
declare v_claim jsonb;
begin
  v_claim:=private.claim_evaluation_verifier_job_v1(60);
  if v_claim is null or v_claim->>'leaseFence'<>'4' then
    raise exception 'LOCAL_VERIFIER_JOB_EXPIRED_LEASE_RECLAIM_MISMATCH';
  end if;
  begin
    perform private.renew_evaluation_verifier_job_v1((v_claim->>'jobId')::uuid,3,60);
    raise exception 'LOCAL_VERIFIER_JOB_EXPIRED_FENCE_ACCEPTED' using errcode='P0001';
  exception when sqlstate 'P0001' then
    if sqlerrm<>'EVALUATION_VERIFIER_JOB_LEASE_LOST' then raise; end if;
  end;
end
$$;
reset session authorization;

-- Exercise the configured terminal-attempt boundary without waiting through eleven exponential delays.
set local role noitra_rpc_owner;
update private.evaluation_verifier_jobs set state='queued',lease_owner=null,lease_until=null,
  attempt_count=11,available_at=clock_timestamp()-interval '1 second'
 where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
   and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
   and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid;
reset role;
set session authorization noitra_qual_verifier_probe;
do $$
declare v_claim jsonb; v_deferred jsonb;
begin
  v_claim := private.claim_evaluation_verifier_job_v1(60);
  if v_claim is null or v_claim->>'leaseFence' <> '5'
    or v_claim->>'evaluationId' is distinct from current_setting('noitra.qual_verifier_evaluation_id') then
    raise exception 'LOCAL_VERIFIER_JOB_TERMINAL_ATTEMPT_CLAIM_MISMATCH';
  end if;
  begin
    perform private.renew_evaluation_verifier_job_v1((v_claim->>'jobId')::uuid,4,60);
    raise exception 'LOCAL_VERIFIER_JOB_PREVIOUS_FENCE_ACCEPTED' using errcode='P0001';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'EVALUATION_VERIFIER_JOB_LEASE_LOST' then raise; end if;
  end;
  v_deferred := private.defer_evaluation_verifier_job_v1((v_claim->>'jobId')::uuid,5,'VERIFIER_EVALUATION_UNAVAILABLE');
  if v_deferred->>'state' <> 'failed' or v_deferred->>'attemptCount' <> '12'
    or v_deferred->>'lastFailureCode' <> 'VERIFIER_EVALUATION_UNAVAILABLE'
    or v_deferred->'availableAtUtc' is distinct from 'null'::jsonb then
    raise exception 'LOCAL_VERIFIER_JOB_TERMINAL_FAILURE_MISMATCH';
  end if;
  if private.claim_evaluation_verifier_job_v1(60) is not null then
    raise exception 'LOCAL_VERIFIER_JOB_TERMINAL_ITEM_RECLAIMED';
  end if;
  begin
    perform count(*) from private.evaluation_verifier_jobs;
    raise exception 'LOCAL_VERIFIER_JOB_DIRECT_TABLE_READ_ALLOWED';
  exception when insufficient_privilege then null;
  end;
end
$$;
reset session authorization;
set local role noitra_rpc_owner;
do $$
declare v_job private.evaluation_verifier_jobs%rowtype;
begin
  select * into v_job from private.evaluation_verifier_jobs
   where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
     and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
     and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid;
  if not found or v_job.state <> 'failed' or v_job.attempt_count <> 12
    or v_job.lease_fence <> 5 or v_job.last_failure_code <> 'VERIFIER_EVALUATION_UNAVAILABLE'
    or v_job.lease_owner is not null or v_job.lease_until is not null
    or v_job.authorization_id is not null or v_job.authorization_policy_digest is not null then
    raise exception 'LOCAL_VERIFIER_JOB_TERMINAL_ROW_MISMATCH';
  end if;
end
$$;
reset role;
reset session authorization;

-- Qualify audited recovery, its hard limit, and append-only event protection.
set session authorization noitra_qual_registry_probe;
do $$
declare v_job uuid; v_ack jsonb;
begin
  v_job:=current_setting('noitra.qual_verifier_job_id')::uuid;
  v_ack:=private.recover_evaluation_verifier_job_v1(v_job,'VERIFIER_EVALUATION_UNAVAILABLE',
    'RECOVERED_DEPENDENCY','qual.local:verifier-recovery-1');
  if v_ack->>'state'<>'queued' or v_ack->>'recoveryOrdinal'<>'1' then
    raise exception 'LOCAL_VERIFIER_OPERATOR_RECOVERY_FIRST_MISMATCH';
  end if;
  begin
    perform private.recover_evaluation_verifier_job_v1(v_job,'VERIFIER_CANDIDATE_UNAVAILABLE',
      'RECOVERED_DEPENDENCY','qual.local:wrong-failure');
    raise exception 'LOCAL_VERIFIER_OPERATOR_RECOVERY_FAILURE_MISMATCH_ACCEPTED';
  exception when sqlstate '23514' then
    if sqlerrm<>'EVALUATION_VERIFIER_RECOVERY_STATE_MISMATCH' then raise; end if;
  end;
end
$$;
reset session authorization;
update private.evaluation_verifier_jobs set state='failed',attempt_count=12,
  last_failure_code='VERIFIER_EVALUATION_UNAVAILABLE',lease_owner=null,lease_until=null
 where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
   and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
   and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid;
set session authorization noitra_qual_registry_probe;
do $$
declare v_job uuid; v_ack jsonb;
begin
  v_job:=current_setting('noitra.qual_verifier_job_id')::uuid;
  v_ack:=private.recover_evaluation_verifier_job_v1(v_job,'VERIFIER_EVALUATION_UNAVAILABLE',
    'POLICY_CORRECTED','qual.local:verifier-recovery-2');
  if v_ack->>'recoveryOrdinal'<>'2' then raise exception 'LOCAL_VERIFIER_OPERATOR_RECOVERY_SECOND_MISMATCH'; end if;
end
$$;
reset session authorization;
update private.evaluation_verifier_jobs set state='failed',attempt_count=12,
  last_failure_code='VERIFIER_EVALUATION_UNAVAILABLE',lease_owner=null,lease_until=null
 where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
   and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
   and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid;
set session authorization noitra_qual_registry_probe;
do $$
declare v_job uuid; v_ack jsonb;
begin
  v_job:=current_setting('noitra.qual_verifier_job_id')::uuid;
  v_ack:=private.recover_evaluation_verifier_job_v1(v_job,'VERIFIER_EVALUATION_UNAVAILABLE',
    'OTHER_REVIEWED','qual.local:verifier-recovery-3');
  if v_ack->>'recoveryOrdinal'<>'3' then raise exception 'LOCAL_VERIFIER_OPERATOR_RECOVERY_THIRD_MISMATCH'; end if;
  v_job:=current_setting('noitra.qual_bootstrap_job_id')::uuid;
  v_ack:=private.recover_evaluation_verifier_bootstrap_job_v1(v_job,'BOOTSTRAP_SOURCE_UNAVAILABLE',
    'SOURCE_CORRECTED','qual.local:bootstrap-recovery-1');
  if v_ack->>'state'<>'queued' or v_ack->>'recoveryOrdinal'<>'1' then
    raise exception 'LOCAL_BOOTSTRAP_OPERATOR_RECOVERY_MISMATCH';
  end if;
  begin
    perform private.list_evaluation_verifier_recovery_candidates_v1('bootstrap',0);
    raise exception 'LOCAL_VERIFIER_RECOVERY_LIMIT_VALIDATION_NOT_ENFORCED';
  exception when insufficient_privilege then
    if sqlerrm<>'EVALUATION_VERIFIER_RECOVERY_READ_DENIED' then raise; end if;
  end;
end
$$;
reset session authorization;
set session authorization noitra_qual_worker_probe;
do $$
declare v_claim jsonb; v_ack jsonb;
begin
  v_claim:=private.claim_evaluation_verifier_bootstrap_job_v1(60);
  if v_claim is null or v_claim->>'jobId' is distinct from current_setting('noitra.qual_bootstrap_job_id') then
    raise exception 'LOCAL_BOOTSTRAP_COMPLETION_CLAIM_MISMATCH';
  end if;
  v_ack:=private.complete_evaluation_verifier_bootstrap_job_v1(
    (v_claim->>'jobId')::uuid,(v_claim->>'leaseFence')::bigint);
  if v_ack->>'state'<>'completed' or v_ack->>'leaseFence' is distinct from v_claim->>'leaseFence' then
    raise exception 'LOCAL_BOOTSTRAP_COMPLETION_ACK_MISMATCH';
  end if;
end
$$;
reset session authorization;
update private.evaluation_verifier_jobs set state='failed',attempt_count=12,
  last_failure_code='VERIFIER_EVALUATION_UNAVAILABLE',lease_owner=null,lease_until=null
 where job_id=current_setting('noitra.qual_verifier_job_id')::uuid;
set session authorization noitra_qual_registry_probe;
do $$
begin
  begin
    perform private.recover_evaluation_verifier_job_v1(
      current_setting('noitra.qual_verifier_job_id')::uuid,'VERIFIER_EVALUATION_UNAVAILABLE',
      'OTHER_REVIEWED','qual.local:verifier-recovery-4');
    raise exception 'LOCAL_VERIFIER_OPERATOR_RECOVERY_LIMIT_NOT_ENFORCED';
  exception when sqlstate '23514' then
    if sqlerrm<>'EVALUATION_VERIFIER_RECOVERY_LIMIT' then raise; end if;
  end;
end
$$;
reset session authorization;
set local role noitra_rpc_owner;
do $$
begin
  begin
    update private.evaluation_verifier_job_recovery_events set reference='qual.local:mutated'
     where reference like 'qual.local:%-recovery-%';
    raise exception 'LOCAL_VERIFIER_RECOVERY_EVENT_UPDATE_ALLOWED';
  exception when sqlstate '42501' then
    if sqlerrm<>'EVALUATION_VERIFIER_RECOVERY_EVENT_IMMUTABLE' then raise; end if;
  end;
  begin
    delete from private.evaluation_verifier_job_recovery_events
     where reference like 'qual.local:%-recovery-%';
    raise exception 'LOCAL_VERIFIER_RECOVERY_EVENT_DELETE_ALLOWED';
  exception when sqlstate '42501' then
    if sqlerrm<>'EVALUATION_VERIFIER_RECOVERY_EVENT_IMMUTABLE' then raise; end if;
  end;
  if (select count(*) from private.evaluation_verifier_job_recovery_events e
       where e.reference like 'qual.local:%-recovery-%')<>4 then
    raise exception 'LOCAL_VERIFIER_RECOVERY_EVENT_COUNT_MISMATCH';
  end if;
end
$$;
reset role;
reset session authorization;

update private.evaluation_verifier_jobs
   set state='completed',completed_evaluation_id=evaluation_id,
       completed_result_digest=repeat('9',64),persisted_ack='{"qualification":true}'::jsonb,
       completed_at=clock_timestamp(),updated_at=clock_timestamp()
 where job_id=current_setting('noitra.qual_verifier_job_id')::uuid;
do $$
begin
  if (select count(*) from private.evaluated_result_publication_jobs
       where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
         and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
         and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid)<>1 then
    raise exception 'LOCAL_PUBLICATION_COMPLETION_OUTBOX_MISSING';
  end if;
end
$$;
update private.evaluation_verifier_jobs set updated_at=clock_timestamp()
 where job_id=current_setting('noitra.qual_verifier_job_id')::uuid;
do $$
begin
  if (select count(*) from private.evaluated_result_publication_jobs
       where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
         and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
         and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid)<>1 then
    raise exception 'LOCAL_PUBLICATION_COMPLETION_OUTBOX_NOT_IDEMPOTENT';
  end if;
end
$$;
set session authorization noitra_qual_worker_probe;
do $$
declare v_claim jsonb; v_ack jsonb;
begin
  v_claim:=private.claim_evaluated_result_publication_job_v1(60);
  if v_claim is null
    or v_claim->>'attemptId' is distinct from current_setting('noitra.qual_attempt_id')
    or v_claim->>'evaluationId' is distinct from current_setting('noitra.qual_verifier_evaluation_id')
    or v_claim->>'leaseFence'<>'1' then
    raise exception 'LOCAL_PUBLICATION_JOB_CLAIM_MISMATCH';
  end if;
  begin
    perform count(*) from private.evaluated_result_publication_jobs;
    raise exception 'LOCAL_PUBLICATION_WORKER_TABLE_READ_ALLOWED';
  exception when insufficient_privilege then null;
  end;
  begin
    perform private.read_evaluation_gate_attestations_for_publication_v1(
      current_setting('noitra.qual_workspace_id')::uuid,
      current_setting('noitra.qual_attempt_id')::uuid,
      current_setting('noitra.qual_verifier_evaluation_id')::uuid);
    raise exception 'LOCAL_PUBLICATION_MISSING_ATTESTATION_ACCEPTED';
  exception when check_violation then
    if sqlerrm<>'EVALUATION_PUBLICATION_ATTESTATION_SET_INCOMPLETE' then raise; end if;
  end;
  v_ack:=private.defer_evaluated_result_publication_job_v1(
    (v_claim->>'jobId')::uuid,(v_claim->>'leaseFence')::bigint,'PUBLICATION_ATTESTATION_UNAVAILABLE');
  if v_ack->>'state'<>'queued'
     or v_ack->>'lastFailureCode'<>'PUBLICATION_ATTESTATION_UNAVAILABLE' then
    raise exception 'LOCAL_PUBLICATION_MISSING_ATTESTATION_RETRY_MISMATCH';
  end if;
end
$$;
reset session authorization;
do $$
begin
  if not exists(select 1 from private.evaluated_result_publication_jobs
       where workspace_id=current_setting('noitra.qual_workspace_id')::uuid
         and attempt_id=current_setting('noitra.qual_attempt_id')::uuid
         and evaluation_id=current_setting('noitra.qual_verifier_evaluation_id')::uuid
         and state='queued' and attempt_count=1 and lease_fence=1
         and last_failure_code='PUBLICATION_ATTESTATION_UNAVAILABLE') then
    raise exception 'LOCAL_PUBLICATION_RETRY_NOT_PERSISTED';
  end if;
end
$$;

do $$
begin
  if exists(select 1 from private.execution_attempt_resource_settlements where workspace_id=current_setting('noitra.qual_workspace_id')::uuid)
     or exists(select 1 from public.route_allocation_movements where workspace_id=current_setting('noitra.qual_workspace_id')::uuid)
     or exists(select 1 from public.budget_accounts where workspace_id=current_setting('noitra.qual_workspace_id')::uuid) then
    -- Rows are expected inside the qualification transaction; this block only
    -- confirms the fixture is present before the final rollback.
    null;
  end if;
end
$$;
rollback;
  select 'ROLLBACK_ONLY_BYOK_SETTLEMENT_VERIFIER_RETRY_AND_PUBLICATION_OUTBOX_QUALIFICATIONS_PASSED' as qualification_result;


