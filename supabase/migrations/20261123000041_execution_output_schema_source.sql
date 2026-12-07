-- Resolve the exact approved plan output schema under the active model-node lease.
begin;

grant select on public.route_bindings, public.route_decisions to noitra_rpc_owner;
grant select on private.execution_node_jobs, private.plan_decisions, private.plan_candidates,
  private.plan_input_refs,
  private.planning_catalog_live_status, private.planning_recipe_live_status,
  private.planning_template_live_status, private.planning_recipe_step_revisions,
  private.planning_recipe_step_output_schemas, private.planning_schema_revisions
  to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_execution_output_schema_v1(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_plan jsonb;
  v_node jsonb;
  v_output jsonb;
  v_candidate record;
  v_schema record;
  v_now timestamptz;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_OUTPUT_SCHEMA_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  v_now := clock_timestamp();
  if v_job.lease_until <= v_now then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_binding from public.route_bindings b
   where b.workspace_id=v_job.workspace_id and b.route_binding_id=v_job.route_binding_id
     and b.run_id=v_job.run_id and b.lane_id=v_job.lane_id
     and b.stage_generation=v_job.stage_generation for share;
  if not found or exists (
    select 1 from public.route_binding_invalidation_events i
     where i.workspace_id=v_job.workspace_id and i.route_binding_id=v_job.route_binding_id
       and i.run_id=v_job.run_id and i.lane_id=v_job.lane_id
       and i.stage_generation=v_job.stage_generation
  ) then
    raise exception 'ROUTE_BINDING_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_decision from public.route_decisions d
   where d.workspace_id=v_job.workspace_id and d.route_decision_id=v_job.route_decision_id
     and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id
     and d.stage_generation=v_job.stage_generation and d.decision_kind='search'
     and d.status in ('selected','selected_approximate') for share;
  if not found or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_binding.route_decision_digest <> v_decision.decision_digest then
    raise exception 'ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_plan := v_decision.decision_input->'plan';
  if jsonb_typeof(v_plan) <> 'object' or v_plan->>'digest' is null
     or jsonb_typeof(v_plan->'body') <> 'object' then
    raise exception 'EXECUTION_PLAN_DIGEST_INVALID' using errcode = 'P0001';
  end if;
  if v_binding.binding_body->>'planDigest' is distinct from v_plan->>'digest' then
    raise exception 'EXECUTION_ROUTE_PLAN_MISMATCH' using errcode = 'P0001';
  end if;
  select n.value into v_node
    from pg_catalog.jsonb_array_elements(v_plan#>'{body,nodes}') n(value)
   where n.value->>'id'=v_job.node_id;
  if v_node is null or v_node->>'kind' <> 'generate'
     or jsonb_typeof(v_node->'outputs') <> 'array'
     or jsonb_array_length(v_node->'outputs') <> 1 then
    raise exception 'EXECUTION_OUTPUT_SCHEMA_NODE_UNSUPPORTED' using errcode = 'P0001';
  end if;
  v_output := v_node->'outputs'->0;

  -- plan_candidates binds candidate_digest to canonical_body and canonical_body
  -- to candidate_body. Match both persisted values to the route plan; jsonb::text
  -- is not the application's canonical JSON serialization.
  select pc.candidate_id,pc.candidate_digest,pc.candidate_body into v_candidate
    from private.plan_candidates pc
    join private.plan_decisions pd on pd.workspace_id=pc.workspace_id
      and pd.decision_id=pc.decision_id and pd.run_id=v_job.run_id
      and pd.lane_id=v_job.lane_id and pd.stage_generation=v_job.stage_generation
      and pd.is_winner and pd.status in ('prepared','partial')
    join private.plan_input_refs pir on pir.workspace_id=pd.workspace_id
      and pir.decision_id=pd.decision_id and pir.catalog_revision_id=pc.catalog_revision_id
    join private.planning_catalog_live_status cls on cls.catalog_revision_id=pc.catalog_revision_id
      and cls.status='active' and cls.epoch=pir.catalog_epoch
    join private.planning_recipe_live_status rls on rls.recipe_revision_id=pc.recipe_revision_id
      and rls.status='active' and rls.epoch=pc.recipe_epoch
    join private.planning_template_live_status tls on tls.template_revision_id=pc.template_revision_id
      and tls.status='active' and tls.epoch=pc.template_epoch
   where pc.workspace_id=v_job.workspace_id and pc.candidate_digest=v_plan->>'digest'
     and pc.candidate_body=v_plan->'body'
     and pc.catalog_revision=v_plan#>>'{body,recipeCatalogRevision}'
     and pc.recipe_revision=v_plan#>>'{body,recipeRevision}'
     and pc.template_revision=v_plan#>>'{body,templateRevision}'
     and pc.template_revision_id=tls.template_revision_id;
  if not found then
    raise exception 'EXECUTION_PLAN_CANDIDATE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_candidate.candidate_digest is distinct from v_plan->>'digest'
     or v_candidate.candidate_body is distinct from v_plan->'body' then
    raise exception 'EXECUTION_PLAN_CANDIDATE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select sr.schema_revision_id,sr.schema_ref,sr.revision,sr.digest,sr.schema_body,
      convert_from(sr.canonical_body,'UTF8') as canonical_body
    into v_schema
    from private.plan_candidates pc
    join private.plan_node_specs ns on ns.workspace_id=pc.workspace_id
      and ns.candidate_id=pc.candidate_id and ns.node_id=v_job.node_id
    join private.planning_recipe_step_revisions step on step.recipe_revision_id=pc.recipe_revision_id
      and step.step_ref=ns.recipe_step_ref and step.step_kind='generate'
    join private.planning_recipe_step_output_schemas os on os.recipe_revision_id=step.recipe_revision_id
      and os.step_ref=step.step_ref and os.port=v_output->>'port'
    join private.planning_schema_revisions sr on sr.schema_revision_id=os.schema_revision_id
      and sr.schema_ref=v_output->>'schemaRef' and sr.approval_state='approved'
   where pc.workspace_id=v_job.workspace_id and pc.candidate_id=v_candidate.candidate_id;
  if not found then
    raise exception 'EXECUTION_OUTPUT_SCHEMA_UNAVAILABLE' using errcode = 'P0001';
  end if;

  return jsonb_build_object('schemaVersion',1,'workerId',p_worker,
    'workspaceId',v_job.workspace_id,'executionJobId',v_job.execution_job_id,
    'routeBindingId',v_binding.route_binding_id,'routeBindingDigest',v_binding.binding_digest,
    'runId',v_job.run_id,'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,
    'nodeId',v_job.node_id,'leaseFence',v_job.fence::text,'planDigest',v_plan->>'digest',
    'candidateId',v_candidate.candidate_id,'schemaRevisionId',v_schema.schema_revision_id,
    'schemaRef',v_schema.schema_ref,'schemaRevision',v_schema.revision,
    'schemaDigest',v_schema.digest,'schemaBody',v_schema.schema_body,
    'canonicalBody',v_schema.canonical_body,'outputPort',v_output->>'port');
end
$$;

alter function private.read_execution_output_schema_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.read_execution_output_schema_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_execution_output_schema_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
