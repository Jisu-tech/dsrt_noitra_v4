-- Read approved output schemas for future-input route bounds under a live routing lease.
-- This creates no route authority and exposes schemas only to the worker role.
begin;

grant select on public.runs, public.run_lanes to noitra_rpc_owner;
grant select on private.routing_jobs, private.plan_decisions, private.plan_input_refs,
  private.plan_candidates, private.plan_node_specs,
  private.planning_catalog_live_status, private.planning_recipe_live_status,
  private.planning_template_live_status, private.planning_recipe_step_revisions,
  private.planning_recipe_step_output_schemas, private.planning_schema_revisions
  to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_routing_plan_output_schemas_v1(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_fence bigint,
  p_candidate_id uuid,
  p_candidate_digest text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.routing_jobs%rowtype;
  v_candidate private.plan_candidates%rowtype;
  v_edge_count integer;
  v_schema_count integer;
  v_schemas jsonb;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_fence is null or p_fence < 1 or p_candidate_id is null
     or p_candidate_digest is null or p_candidate_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_ROUTING_OUTPUT_SCHEMA_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job
    from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'ROUTING_LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.runs r
    join public.run_lanes l on l.workspace_id = r.workspace_id
      and l.run_id = r.id and l.id = v_job.lane_id
    where r.workspace_id = p_workspace_id and r.id = v_job.run_id
      and r.status in ('queued','running') and l.status in ('queued','running')
  ) then
    raise exception 'ROUTING_RUN_OR_LANE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select pc.* into v_candidate
    from private.plan_candidates pc
    join private.plan_decisions pd on pd.workspace_id = pc.workspace_id
      and pd.decision_id = pc.decision_id and pd.run_id = v_job.run_id
      and pd.lane_id = v_job.lane_id and pd.stage_generation = v_job.stage_generation
      and pd.is_winner and pd.status in ('prepared','partial')
    join private.plan_input_refs pir on pir.workspace_id = pd.workspace_id
      and pir.decision_id = pd.decision_id and pir.catalog_revision_id = pc.catalog_revision_id
    join private.planning_catalog_live_status cls on cls.catalog_revision_id = pc.catalog_revision_id
      and cls.status = 'active' and cls.epoch = pir.catalog_epoch
    join private.planning_recipe_live_status rls on rls.recipe_revision_id = pc.recipe_revision_id
      and rls.status = 'active' and rls.epoch = pc.recipe_epoch
    join private.planning_template_live_status tls on tls.template_revision_id = pc.template_revision_id
      and tls.status = 'active' and tls.epoch = pc.template_epoch
   where pc.workspace_id = p_workspace_id and pc.decision_id = v_job.plan_decision_id
     and pc.candidate_id = p_candidate_id and pc.candidate_digest = p_candidate_digest
     and pc.candidate_body->>'schemaVersion' = '1'
   for share of pc, pd, pir, cls, rls, tls;
  if not found then
    raise exception 'ROUTING_PLAN_CANDIDATE_OR_SCHEMA_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  with edges as (
    select distinct edge.value->>'producerId' as producer_id,
      edge.value->>'port' as port, edge.value->>'schemaRef' as schema_ref
      from pg_catalog.jsonb_array_elements(v_candidate.candidate_body->'nodes') consumer(value)
      cross join lateral pg_catalog.jsonb_array_elements(consumer.value->'inputs') edge(value)
     where edge.value->>'kind' = 'edge'
  )
  select count(*)::integer into v_edge_count from edges;
  if v_edge_count > 32 then
    raise exception 'ROUTING_OUTPUT_SCHEMA_EDGE_LIMIT_EXCEEDED' using errcode = 'P0001';
  end if;

  with edges as (
    select distinct edge.value->>'producerId' as producer_id,
      edge.value->>'port' as port, edge.value->>'schemaRef' as schema_ref
      from pg_catalog.jsonb_array_elements(v_candidate.candidate_body->'nodes') consumer(value)
      cross join lateral pg_catalog.jsonb_array_elements(consumer.value->'inputs') edge(value)
     where edge.value->>'kind' = 'edge'
  ), joined as (
    select e.producer_id, e.port, e.schema_ref, ns.recipe_step_ref,
      producer.value->>'kind' as node_kind,
      coalesce((producer.value#>>'{limits,maxMaterializedBytes}')::integer, -1) as max_materialized_bytes,
      sr.schema_revision_id, sr.revision as schema_revision, sr.digest as schema_digest,
      sr.schema_body, encode(sr.canonical_body, 'base64') as canonical_body_base64
      from edges e
      join pg_catalog.jsonb_array_elements(v_candidate.candidate_body->'nodes') producer(value)
        on producer.value->>'id' = e.producer_id
      join private.plan_node_specs ns on ns.workspace_id = p_workspace_id
        and ns.candidate_id = v_candidate.candidate_id and ns.node_id = e.producer_id
        and ns.node_kind = producer.value->>'kind' and ns.node_spec = producer.value
      join private.planning_recipe_step_revisions step on step.recipe_revision_id = v_candidate.recipe_revision_id
        and step.step_ref = ns.recipe_step_ref and step.step_kind = ns.node_kind
      join private.planning_recipe_step_output_schemas os on os.recipe_revision_id = step.recipe_revision_id
        and os.step_ref = step.step_ref and os.port = e.port
      join private.planning_schema_revisions sr on sr.schema_revision_id = os.schema_revision_id
        and sr.schema_ref = e.schema_ref and sr.approval_state = 'approved'
  )
  select count(*)::integer,
    coalesce(jsonb_agg(jsonb_build_object(
      'producerNodeId', producer_id,
      'port', port,
      'schemaRef', schema_ref,
      'schemaRevisionId', schema_revision_id,
      'schemaRevision', schema_revision,
      'schemaDigest', schema_digest,
      'schemaBody', schema_body,
      'canonicalBodyBase64', canonical_body_base64,
      'maxMaterializedBytes', max_materialized_bytes
    ) order by producer_id, port, schema_ref), '[]'::jsonb)
    into v_schema_count, v_schemas
    from joined;

  if v_schema_count <> v_edge_count
     or exists (select 1 from pg_catalog.jsonb_array_elements(v_schemas) item(value)
       where coalesce((item.value->>'maxMaterializedBytes')::integer, -1) < 1) then
    raise exception 'ROUTING_OUTPUT_SCHEMA_SET_INCOMPLETE' using errcode = 'P0001';
  end if;

  v_result := jsonb_build_object(
    'schemaVersion', 1,
    'workerId', p_worker,
    'workspaceId', p_workspace_id,
    'routingJobId', p_routing_job_id,
    'fence', p_fence::text,
    'candidateId', p_candidate_id,
    'candidateDigest', v_candidate.candidate_digest,
    'outputs', v_schemas
  );
  if pg_catalog.octet_length(pg_catalog.convert_to(v_result::text, 'UTF8')) > 4_194_304 then
    raise exception 'ROUTING_OUTPUT_SCHEMA_PROJECTION_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

alter function private.read_routing_plan_output_schemas_v1(uuid,uuid,uuid,bigint,uuid,text)
  owner to noitra_rpc_owner;
revoke all on function private.read_routing_plan_output_schemas_v1(uuid,uuid,uuid,bigint,uuid,text)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.read_routing_plan_output_schemas_v1(uuid,uuid,uuid,bigint,uuid,text)
  to noitra_worker;
reset role;
commit;
