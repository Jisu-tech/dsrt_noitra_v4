-- Committed synthetic fixture for the two-session SKIP LOCKED recovery check.
-- The runner always removes this workspace and its Auth identity in a finally
-- block. No provider calls or credential material are used.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
set constraints all deferred;
-- All fixture rows are constructed directly, so suppress application triggers
-- during setup. The recovery RPC is invoked later in independent sessions with
-- the normal trigger configuration restored.
set local session_replication_role=replica;

do $$
begin
  if current_database()<>'postgres' or current_user<>'postgres'
    or split_part(current_setting('server_version'),'.',1)::integer<>17
    or (select count(*) from supabase_migrations.schema_migrations)<>276
    or (select version from supabase_migrations.schema_migrations order by version desc limit 1)<>'20261207000011'
    or exists(select 1 from auth.users)
    or exists(select 1 from public.workspaces)
    or exists(select 1 from private.execution_node_jobs where state='leased' and lease_until<=clock_timestamp()) then
    raise exception 'LOCAL_RECOVERY_CONCURRENCY_BASELINE_MISMATCH';
  end if;
end
$$;

insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,
  raw_user_meta_data,created_at,updated_at)
values(:'user_id'::uuid,'authenticated','authenticated',:'email','','now'::timestamptz,
  '{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,clock_timestamp(),clock_timestamp());
insert into public.workspaces(id,name) values(:'workspace_id'::uuid,'Recovery concurrency qualification');
insert into public.memberships(workspace_id,user_id,role,state)
values(:'workspace_id'::uuid,:'user_id'::uuid,'owner','active');
insert into public.input_snapshots(workspace_id,id,schema_version,digest,payload,created_by)
values(:'workspace_id'::uuid,:'input_id'::uuid,1,repeat('a',64),'{}'::jsonb,:'user_id'::uuid);
insert into public.quotes(workspace_id,id,user_id,request_digest,proposal,expires_at,pins,limits)
values(:'workspace_id'::uuid,:'quote_id'::uuid,:'user_id'::uuid,repeat('b',64),'{}'::jsonb,
  clock_timestamp()+interval '1 hour','{}'::jsonb,'{}'::jsonb);
insert into public.runs(workspace_id,id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
values(:'workspace_id'::uuid,:'run_id'::uuid,:'user_id'::uuid,'work','running',:'input_id'::uuid,
  :'quote_id'::uuid,repeat('c',64),'{"profile":"live","billingMode":"provider_direct_byok"}'::jsonb);
insert into public.run_lanes(workspace_id,run_id,id,kind,status)
values(:'workspace_id'::uuid,:'run_id'::uuid,:'lane_id'::uuid,'noitra','running');
insert into public.jobs(workspace_id,run_id,lane_id,kind,state,gate_state)
values(:'workspace_id'::uuid,:'run_id'::uuid,:'lane_id'::uuid,'noitra','ready','execution');

-- The qualification creates route lineage as controlled fixture data. Bypass
-- route publication triggers only for these rows; database constraints remain
-- enabled, and normal trigger behavior is restored before the job is queued.
insert into public.route_decisions(workspace_id,route_decision_id,run_id,lane_id,stage_generation,
  mode,lane_kind,plan_decision_id,plan_candidate_id,plan_digest,policy_revision_id,catalog_snapshot_id,
  cost_model_revision_id,decision_kind,status,selection_basis,decision_input,decision_body,canonical_input,
  canonical_decision,input_digest,decision_digest,route_decision_digest,worker_id,lease_fence)
values(:'workspace_id'::uuid,:'decision_id'::uuid,:'run_id'::uuid,:'lane_id'::uuid,1,'work','noitra',
  gen_random_uuid(),gen_random_uuid(),repeat('9',64),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),
  'search','selected','upper_bound','{"qualification":true}'::jsonb,
  jsonb_build_object('status','selected','digest',repeat('8',64)),
  convert_to('{"qualification": true}','UTF8'),
  convert_to('{"digest": "'||repeat('8',64)||'", "status": "selected"}','UTF8'),
  encode(extensions.digest(convert_to('{"qualification": true}','UTF8'),'sha256'),'hex'),
  encode(extensions.digest(convert_to('{"digest": "'||repeat('8',64)||'", "status": "selected"}','UTF8'),'sha256'),'hex'),
  repeat('8',64),:'worker_id'::uuid,1);

insert into public.route_bindings(workspace_id,route_binding_id,route_decision_id,run_id,lane_id,
  stage_generation,binding_digest,binding_body,canonical_body,route_decision_digest,allocation_set_digest,created_by)
select :'workspace_id'::uuid,:'binding_id'::uuid,:'decision_id'::uuid,:'run_id'::uuid,:'lane_id'::uuid,1,
  encode(extensions.digest(convert_to(body::text,'UTF8'),'sha256'),'hex'),body,convert_to(body::text,'UTF8'),
  repeat('8',64),repeat('a',64),:'user_id'::uuid
from (select jsonb_build_object('schemaVersion',1,'routeDecisionDigest',repeat('8',64),
  'allocationSetDigest',repeat('a',64),'dataPolicyDigest',repeat('b',64),
  'dataClassificationDigest',repeat('c',64),'requiredDataClasses','["public"]'::jsonb) as body) as fixture;

with fixture as (
  select gen_random_uuid() as deployment_id,gen_random_uuid() as capability_id,
    gen_random_uuid() as tariff_id,gen_random_uuid() as grant_id,
    clock_timestamp()+interval '1 hour' as deadline
), node as (
  select fixture.*,
    jsonb_build_object('schemaVersion',1,'nodeId','qual-reaper-lock-node','executionKind','model',
      'routeOptionId','provider-test','routeRevision','qual-route-v1','adapterRevision','qual-adapter-v1',
      'deploymentRevisionId',deployment_id::text,'capabilityRevisionId',capability_id::text,
      'tariffRevisionId',tariff_id::text,'routeControlEpoch','1','credentialSourceKind','byok_entitlement',
      'grantRef',grant_id::text,'credentialEpoch','1','localAdapterProofRef',null,'localControlEpoch',null,
      'inputUpper','100','outputUpper','100','requiredGateIds','[]'::jsonb,'attemptMax','1',
      'dataPolicyDigest',repeat('b',64),'dataClassificationDigest',repeat('c',64),
      'requiredDataClasses','["public"]'::jsonb,'allowedDataClasses','["public"]'::jsonb,
      'operation','chat.completion','deadlineUtc',
      to_char(deadline at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) as bound_node
  from fixture
)
insert into public.route_bound_nodes(workspace_id,route_binding_id,run_id,lane_id,stage_generation,
  node_id,node_ordinal,execution_kind,route_option_id,route_revision,adapter_revision,
  deployment_revision_id,capability_revision_id,tariff_revision_id,route_control_epoch,
  credential_source_kind,grant_ref,credential_epoch,attempt_max,input_upper,output_upper,
  deadline_at,required_gate_ids,bound_node)
select :'workspace_id'::uuid,:'binding_id'::uuid,:'run_id'::uuid,:'lane_id'::uuid,1,
  'qual-reaper-lock-node',0,'model','provider-test','qual-route-v1','qual-adapter-v1',
  deployment_id,capability_id,tariff_id,1,'byok_entitlement',grant_id,1,1,'100','100',
  deadline,'{}',bound_node from node;

insert into private.route_execution_outbox(workspace_id,outbox_id,routing_job_id,route_binding_id,
  run_id,lane_id,stage_generation,binding_digest,event_type)
select :'workspace_id'::uuid,:'outbox_id'::uuid,:'routing_job_id'::uuid,:'binding_id'::uuid,
  :'run_id'::uuid,:'lane_id'::uuid,1,binding_digest,'route_bound'
from public.route_bindings where workspace_id=:'workspace_id'::uuid and route_binding_id=:'binding_id'::uuid;

insert into private.execution_node_jobs(workspace_id,execution_job_id,route_outbox_id,route_binding_id,
  route_decision_id,run_id,lane_id,stage_generation,node_id,node_ordinal,execution_kind,state,
  lease_owner,lease_until,fence,attempts)
select :'workspace_id'::uuid,:'job_id'::uuid,:'outbox_id'::uuid,:'binding_id'::uuid,:'decision_id'::uuid,
  :'run_id'::uuid,:'lane_id'::uuid,1,'qual-reaper-lock-node',0,'model','leased',:'worker_id'::uuid,
  clock_timestamp()-interval '1 second',7,1;

commit;
\echo QUAL_RECOVERY_FIXTURE_COMMITTED


