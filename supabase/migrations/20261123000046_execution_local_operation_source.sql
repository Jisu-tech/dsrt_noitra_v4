-- Resolve local operation semantics, output schemas, and qualification evidence
-- only from the selected plan and currently leased local execution node.
begin;

grant select on private.execution_node_jobs, private.plan_decisions, private.plan_candidates,
  private.plan_node_specs, private.plan_input_refs, private.planning_catalog_live_status, private.planning_recipe_live_status,
  private.planning_template_live_status, private.planning_recipe_step_revisions,
  private.planning_recipe_step_output_schemas, private.planning_schema_revisions
  to noitra_rpc_owner;
grant select on public.route_bindings, public.route_decisions, public.route_bound_nodes,
  public.route_binding_invalidation_events, public.local_adapter_qualifications to noitra_rpc_owner;
create table public.local_adapter_controls (
  route_revision text not null check (route_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  adapter_revision text not null check (adapter_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  enabled boolean not null default false,
  revoked boolean not null default false,
  epoch bigint not null check (epoch between 1 and 9007199254740991),
  changed_at timestamptz not null default clock_timestamp(),
  changed_by uuid not null references auth.users(id) on delete restrict,
  primary key (route_revision,adapter_revision),
  check (not revoked or not enabled)
);
create table public.local_adapter_control_events (
  route_revision text not null,
  adapter_revision text not null,
  prior_epoch bigint not null check (prior_epoch between 0 and 9007199254740991),
  resulting_epoch bigint not null check (resulting_epoch between 1 and 9007199254740991),
  action text not null check (action in ('enable','disable','revoke')),
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  actor_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp(),
  primary key (route_revision,adapter_revision,resulting_epoch),
  check (resulting_epoch=prior_epoch+1),
  foreign key (route_revision,adapter_revision)
    references public.local_adapter_controls(route_revision,adapter_revision) on delete restrict
);
alter table public.local_adapter_controls enable row level security;
alter table public.local_adapter_control_events enable row level security;
create policy local_adapter_controls_rpc_owner on public.local_adapter_controls
  for all to noitra_rpc_owner using (true) with check (true);
create policy local_adapter_control_events_rpc_owner on public.local_adapter_control_events
  for all to noitra_rpc_owner using (true) with check (true);
revoke all on public.local_adapter_controls,public.local_adapter_control_events
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert,update on public.local_adapter_controls to noitra_rpc_owner;
grant select,insert on public.local_adapter_control_events to noitra_rpc_owner;
create trigger local_adapter_control_events_append_only
  before update or delete on public.local_adapter_control_events
  for each row execute function private.reject_append_only_change();
set local role noitra_rpc_owner;

create function private.set_local_adapter_control_v1(
  p_route_revision text,p_adapter_revision text,p_expected_epoch bigint,
  p_action text,p_reason_code text,p_actor_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_current public.local_adapter_controls%rowtype;
  v_prior bigint;
  v_epoch bigint;
  v_enabled boolean;
  v_revoked boolean;
begin
  if p_route_revision is null or p_route_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_adapter_revision is null or p_adapter_revision !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     or p_expected_epoch is null or p_expected_epoch < 0 or p_expected_epoch > 9007199254740991
     or p_action is null or p_action not in ('enable','disable','revoke')
     or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' or p_actor_id is null then
    raise exception 'INVALID_LOCAL_ADAPTER_CONTROL_REQUEST' using errcode = 'P0001';
  end if;
  if p_action='enable' and not exists(select 1 from public.local_adapter_qualifications q
      where q.route_revision=p_route_revision and q.adapter_revision=p_adapter_revision
        and q.valid_until>clock_timestamp()) then
    raise exception 'LOCAL_ADAPTER_QUALIFICATION_REQUIRED' using errcode = '55000';
  end if;
  select * into v_current from public.local_adapter_controls c
   where c.route_revision=p_route_revision and c.adapter_revision=p_adapter_revision for update;
  if found then
    if v_current.epoch<>p_expected_epoch then
      raise exception 'LOCAL_ADAPTER_CONTROL_EPOCH_CONFLICT' using errcode = 'P0001';
    end if;
    if v_current.revoked and p_action='enable' then
      raise exception 'LOCAL_ADAPTER_CONTROL_REVOKED' using errcode = '55000';
    end if;
    if v_current.epoch=9007199254740991 then
      raise exception 'LOCAL_ADAPTER_CONTROL_EPOCH_EXHAUSTED' using errcode = '22003';
    end if;
    v_prior:=v_current.epoch;
    v_epoch:=v_current.epoch+1;
    v_enabled:=p_action='enable';
    v_revoked:=v_current.revoked or p_action='revoke';
    update public.local_adapter_controls set enabled=v_enabled,revoked=v_revoked,epoch=v_epoch,
      changed_at=clock_timestamp(),changed_by=p_actor_id
     where route_revision=p_route_revision and adapter_revision=p_adapter_revision;
  else
    if p_expected_epoch<>0 then
      raise exception 'LOCAL_ADAPTER_CONTROL_EPOCH_CONFLICT' using errcode = 'P0001';
    end if;
    v_prior:=0;
    v_epoch:=1;
    v_enabled:=p_action='enable';
    v_revoked:=p_action='revoke';
    insert into public.local_adapter_controls(route_revision,adapter_revision,enabled,revoked,epoch,changed_by)
    values(p_route_revision,p_adapter_revision,v_enabled,v_revoked,v_epoch,p_actor_id);
  end if;
  insert into public.local_adapter_control_events(route_revision,adapter_revision,prior_epoch,
    resulting_epoch,action,reason_code,actor_id)
  values(p_route_revision,p_adapter_revision,v_prior,v_epoch,p_action,p_reason_code,p_actor_id);
  return jsonb_build_object('schemaVersion',1,'routeRevision',p_route_revision,
    'adapterRevision',p_adapter_revision,'enabled',v_enabled,'revoked',v_revoked,
    'epoch',v_epoch::text,'action',p_action);
end
$$;
alter function private.set_local_adapter_control_v1(text,text,bigint,text,text,uuid) owner to noitra_rpc_owner;
revoke all on function private.set_local_adapter_control_v1(text,text,bigint,text,text,uuid)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.set_local_adapter_control_v1(text,text,bigint,text,text,uuid)
  to noitra_registry_operator;

create function private.read_execution_node_local_operation_v1(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_bound_node public.route_bound_nodes%rowtype;
  v_qualification public.local_adapter_qualifications%rowtype;
  v_control public.local_adapter_controls%rowtype;
  v_plan jsonb;
  v_node jsonb;
  v_option jsonb;
  v_candidate record;
  v_step record;
  v_outputs jsonb;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_LOCAL_OPERATION_SOURCE_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'local'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.runs r join public.run_lanes l
      on l.workspace_id=r.workspace_id and l.run_id=r.id
      join public.jobs q on q.workspace_id=l.workspace_id and q.run_id=l.run_id and q.lane_id=l.id
      join public.workspaces w on w.id=r.workspace_id and w.state='active'
      join public.memberships m on m.workspace_id=r.workspace_id and m.user_id=r.user_id and m.state='active'
     where r.workspace_id=p_workspace_id and r.id=v_job.run_id and r.status in ('queued','running')
       and l.id=v_job.lane_id and l.status in ('queued','running')
       and q.state='ready' and q.gate_state='execution'
  ) or exists (
    select 1 from public.route_binding_invalidation_events i where i.workspace_id=p_workspace_id
     and i.route_binding_id=v_job.route_binding_id and i.run_id=v_job.run_id
     and i.lane_id=v_job.lane_id and i.stage_generation=v_job.stage_generation
  ) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_binding from public.route_bindings b
   where b.workspace_id=p_workspace_id and b.route_binding_id=v_job.route_binding_id
     and b.run_id=v_job.run_id and b.lane_id=v_job.lane_id
     and b.stage_generation=v_job.stage_generation for share;
  select * into v_decision from public.route_decisions d
   where d.workspace_id=p_workspace_id and d.route_decision_id=v_job.route_decision_id
     and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id
     and d.stage_generation=v_job.stage_generation and d.decision_kind='search'
     and d.status in ('selected','selected_approximate') for share;
  if not found or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_binding.route_decision_digest <> v_decision.route_decision_digest
     or v_binding.binding_body->>'planDigest' is distinct from v_decision.plan_digest then
    raise exception 'ROUTE_BINDING_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_plan := v_decision.decision_input->'plan';
  if jsonb_typeof(v_plan) is distinct from 'object'
     or v_plan->>'digest' is distinct from v_decision.plan_digest then
    raise exception 'EXECUTION_PLAN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select n.value into v_node from pg_catalog.jsonb_array_elements(v_plan#>'{body,nodes}') n(value)
   where n.value->>'id'=v_job.node_id;
  if v_node is null or v_node->>'kind' <> 'assemble'
     or jsonb_typeof(v_node->'localOperation') is distinct from 'object' then
    raise exception 'EXECUTION_LOCAL_OPERATION_UNAVAILABLE' using errcode = '55000';
  end if;
  select * into v_bound_node from public.route_bound_nodes n
   where n.workspace_id=p_workspace_id and n.route_binding_id=v_job.route_binding_id
     and n.run_id=v_job.run_id and n.lane_id=v_job.lane_id
     and n.stage_generation=v_job.stage_generation and n.node_id=v_job.node_id for share;
  if not found or v_bound_node.execution_kind <> 'local' then
    raise exception 'EXECUTION_LOCAL_BINDING_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_bound_node.deadline_at <= clock_timestamp() then
    raise exception 'EXECUTION_LOCAL_DEADLINE_EXPIRED' using errcode = '55000';
  end if;
  select * into v_control from public.local_adapter_controls c
   where c.route_revision=v_bound_node.route_revision
     and c.adapter_revision=v_bound_node.adapter_revision and c.enabled and not c.revoked for share;
  if not found or v_control.epoch<>v_bound_node.local_control_epoch then
    raise exception 'EXECUTION_LOCAL_CONTROL_UNAVAILABLE' using errcode = '55000';
  end if;
  select r.value into v_option from pg_catalog.jsonb_array_elements(v_decision.decision_input->'routes') r(value)
   where r.value->>'optionId'=v_bound_node.route_option_id and r.value->>'nodeId'=v_job.node_id;
  if v_option is null or v_option->>'executionKind' <> 'local'
     or v_option->>'routeRevision' is distinct from v_bound_node.route_revision
     or v_option->>'adapterRevision' is distinct from v_bound_node.adapter_revision
     or v_option->'localProof'->>'digest' is distinct from v_bound_node.local_adapter_proof_ref
     or v_option->'localProof'->>'recipeRevision' is distinct from v_plan#>>'{body,recipeRevision}'
     or v_option->'localProof'->>'taskStratumDigest' is distinct from v_decision.decision_input->>'taskStratumDigest'
     or v_option->'localProof'->>'revocationEpoch' is distinct from v_decision.decision_input#>>'{policy,currentRevocationEpoch}'
     or (v_option->'localProof'->>'validUntilUtc')::timestamptz <= v_bound_node.deadline_at then
    raise exception 'EXECUTION_LOCAL_QUALIFICATION_UNAVAILABLE' using errcode = '55000';
  end if;
  select * into v_qualification from public.local_adapter_qualifications q
   where q.digest=v_bound_node.local_adapter_proof_ref
     and q.route_revision=v_bound_node.route_revision and q.adapter_revision=v_bound_node.adapter_revision
     and q.recipe_revision=v_plan#>>'{body,recipeRevision}'
     and q.task_stratum_digest=v_decision.decision_input->>'taskStratumDigest'
     and q.revocation_epoch=(v_decision.decision_input#>>'{policy,currentRevocationEpoch}')::bigint
     and q.valid_until > v_bound_node.deadline_at for share;
  if not found or v_qualification.qualification is distinct from v_option->'localProof' - 'digest'
     or v_qualification.valid_until is distinct from (v_option->'localProof'->>'validUntilUtc')::timestamptz then
    raise exception 'EXECUTION_LOCAL_QUALIFICATION_UNAVAILABLE' using errcode = '55000';
  end if;

  select pc.candidate_id,pc.recipe_revision_id,pc.candidate_digest,pc.candidate_body into v_candidate
    from private.plan_candidates pc
    join private.plan_decisions pd on pd.workspace_id=pc.workspace_id
      and pd.decision_id=pc.decision_id and pd.run_id=v_job.run_id and pd.lane_id=v_job.lane_id
      and pd.stage_generation=v_job.stage_generation and pd.decision_id=v_decision.plan_decision_id
      and pc.candidate_id=v_decision.plan_candidate_id and pd.is_winner and pd.status in ('prepared','partial')
    join private.plan_input_refs pir on pir.workspace_id=pd.workspace_id
      and pir.decision_id=pd.decision_id and pir.catalog_revision_id=pc.catalog_revision_id
    join private.planning_catalog_live_status cls on cls.catalog_revision_id=pc.catalog_revision_id
      and cls.status='active' and cls.epoch=pir.catalog_epoch
    join private.planning_recipe_live_status rls on rls.recipe_revision_id=pc.recipe_revision_id
      and rls.status='active' and rls.epoch=pc.recipe_epoch
    join private.planning_template_live_status tls on tls.template_revision_id=pc.template_revision_id
      and tls.status='active' and tls.epoch=pc.template_epoch
   where pc.workspace_id=p_workspace_id and pc.candidate_digest=v_plan->>'digest'
     and pc.candidate_body=v_plan->'body'
     and pc.catalog_revision=v_plan#>>'{body,recipeCatalogRevision}'
     and pc.recipe_revision=v_plan#>>'{body,recipeRevision}'
     and pc.template_revision=v_plan#>>'{body,templateRevision}';
  if not found then raise exception 'EXECUTION_PLAN_CANDIDATE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select step.step_ref,step.step_kind,step.step_body,step.step_digest,
      convert_from(step.canonical_body,'UTF8') as canonical_body
    into v_step
    from private.plan_node_specs ns
    join private.planning_recipe_step_revisions step on step.recipe_revision_id=v_candidate.recipe_revision_id
      and step.step_ref=ns.recipe_step_ref
   where ns.workspace_id=p_workspace_id and ns.candidate_id=v_candidate.candidate_id
     and ns.node_id=v_job.node_id;
  if not found or v_step.step_kind <> 'assemble'
     or v_step.step_body->'localOperation' is distinct from v_node->'localOperation' then
    raise exception 'EXECUTION_LOCAL_RECIPE_STEP_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('port',o.port,'schemaRef',s.schema_ref,
      'schemaRevision',s.revision,'schemaDigest',s.digest,'schemaBody',s.schema_body,
      'canonicalBody',convert_from(s.canonical_body,'UTF8')) order by o.port collate "C"),'[]'::jsonb)
    into v_outputs
    from private.planning_recipe_step_output_schemas o
    join private.planning_schema_revisions s on s.schema_revision_id=o.schema_revision_id
      and s.approval_state='approved'
   where o.recipe_revision_id=(select c.recipe_revision_id from private.plan_candidates c
       where c.workspace_id=p_workspace_id and c.candidate_id=v_candidate.candidate_id)
     and o.step_ref=v_step.step_ref;
  if jsonb_array_length(v_outputs) <> jsonb_array_length(v_node->'outputs')
     or exists(select 1 from jsonb_array_elements(v_node->'outputs') p(value)
       where not exists(select 1 from jsonb_array_elements(v_outputs) s(value)
         where s.value->>'port'=p.value->>'port' and s.value->>'schemaRef'=p.value->>'schemaRef')) then
    raise exception 'EXECUTION_LOCAL_OUTPUT_SCHEMAS_UNAVAILABLE' using errcode = '55000';
  end if;

  v_result := jsonb_build_object('schemaVersion',1,'workerId',p_worker,'workspaceId',p_workspace_id,
    'executionJobId',v_job.execution_job_id,'routeBindingId',v_binding.route_binding_id,
    'routeBindingDigest',v_binding.binding_digest,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'stageGeneration',v_job.stage_generation,'nodeId',v_job.node_id,'leaseFence',v_job.fence::text,
    'planDigest',v_plan->>'digest','routeOptionId',v_bound_node.route_option_id,
    'localControlEpoch',v_control.epoch::text,
    'qualificationDigest',v_qualification.digest,'qualification',v_qualification.qualification,
    'recipeStepRef',v_step.step_ref,'recipeStepDigest',v_step.step_digest,
    'recipeStepBody',v_step.step_body,'recipeStepCanonicalBody',v_step.canonical_body,
    'operation',v_step.step_body->'localOperation','outputs',v_outputs);
  if octet_length(convert_to(v_result::text,'UTF8')) > 65536 then
    raise exception 'EXECUTION_LOCAL_OPERATION_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  return v_result;
end
$$;

alter function private.read_execution_node_local_operation_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.read_execution_node_local_operation_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_execution_node_local_operation_v1(uuid,uuid,uuid,bigint) to noitra_worker;

create function private.guard_local_execution_node_authority_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_source jsonb;
  v_job_kind text;
  v_expected integer;
  v_actual integer;
begin
  if tg_table_name='execution_node_artifacts' then
    if new.execution_job_id is null then
      raise exception 'EXECUTION_NODE_ARTIFACT_SCOPE_INVALID' using errcode = '23514';
    end if;
    select j.execution_kind into v_job_kind from private.execution_node_jobs j
     where j.workspace_id=new.workspace_id and j.execution_job_id=new.execution_job_id;
    if not found or v_job_kind <> 'local' then return new; end if;
    -- The artifact row is not yet present during INSERT; use NEW's pinned lease to read source authority.
    v_source := private.read_execution_node_local_operation_v1(new.worker_id,new.workspace_id,
      new.execution_job_id,new.lease_fence);
    if v_source->'operation' is distinct from jsonb_build_object('id','json.object_merge.v1','revision','1.0.0',
         'conflictPolicy','reject_different_values','inputMediaType','application/json','outputMediaType','application/json')
       or new.plan_digest is distinct from v_source->>'planDigest' then
      raise exception 'EXECUTION_LOCAL_OPERATION_ARTIFACT_AUTHORITY_INVALID' using errcode = '23514';
    end if;
    v_expected := jsonb_array_length(v_source->'outputs');
    select count(*)::integer into v_actual
      from jsonb_array_elements(new.artifact_manifest->'body'->'outputs') o(value)
     where exists(select 1 from jsonb_array_elements(v_source->'outputs') s(value)
       where s.value->>'port'=o.value->>'port' and s.value->>'schemaRef'=o.value->>'schemaRef'
         and s.value->>'schemaDigest'=o.value->'schemaValidation'->>'schemaDigest'
         and s.value->>'schemaBody'->>'x-noitra-output-media-type'=o.value->>'declaredMediaType'
         and o.value->'schemaValidation'->>'validatorRevision'='noitra-ajv-draft07-8.20.0-v1'
         and o.value->'schemaValidation'->>'validatedContentSha256'=o.value->>'contentSha256');
    if v_expected is distinct from v_actual or v_actual <> jsonb_array_length(new.artifact_manifest->'body'->'outputs') then
      raise exception 'EXECUTION_LOCAL_OUTPUT_SCHEMA_RECEIPT_INVALID' using errcode = '23514';
    end if;
    return new;
  end if;

  if old.execution_kind='local' and old.state='leased' and new.state='succeeded' then
    v_source := private.read_execution_node_local_operation_v1(old.lease_owner,old.workspace_id,
      old.execution_job_id,old.fence);
    if not exists(select 1 from private.execution_node_artifacts a
       where a.workspace_id=old.workspace_id and a.execution_job_id=old.execution_job_id
         and a.route_binding_id=old.route_binding_id and a.run_id=old.run_id and a.lane_id=old.lane_id
         and a.stage_generation=old.stage_generation and a.node_id=old.node_id
         and a.worker_id=old.lease_owner and a.lease_fence=old.fence
         and a.plan_digest=v_source->>'planDigest') then
      raise exception 'EXECUTION_LOCAL_ARTIFACT_NOT_READY' using errcode = '23514';
    end if;
  end if;
  return new;
end
$$;

alter function private.guard_local_execution_node_authority_v1() owner to noitra_rpc_owner;
revoke all on function private.guard_local_execution_node_authority_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.guard_local_execution_node_authority_v1() to postgres;
create trigger execution_node_artifacts_local_authority
  before insert on private.execution_node_artifacts
  for each row
  execute function private.guard_local_execution_node_authority_v1();
reset role;
create trigger execution_node_jobs_local_completion_authority
  before update of state on private.execution_node_jobs
  for each row when (old.execution_kind='local' and old.state='leased' and new.state='succeeded')
  execute function private.guard_local_execution_node_authority_v1();

commit;
