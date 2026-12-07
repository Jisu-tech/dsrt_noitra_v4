-- N4 Work/raw single-model route handoff into the fenced execution queue.
begin;
grant select on public.input_snapshots, public.route_decisions, public.route_bound_nodes to noitra_rpc_owner;
set local role noitra_rpc_owner;

create or replace function private.queue_execution_nodes_from_route_outbox()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_decision public.route_decisions%rowtype;
  v_node_count integer;
  v_bound_count integer;
  v_queued_count integer;
begin
  select d.* into v_decision
    from public.route_decisions d
    join public.route_bindings b on b.workspace_id = d.workspace_id
      and b.route_decision_id = d.route_decision_id
      and b.route_binding_id = new.route_binding_id
      and b.run_id = new.run_id and b.lane_id = new.lane_id
      and b.stage_generation = new.stage_generation
      and b.binding_digest = new.binding_digest
   where d.workspace_id = new.workspace_id and d.run_id = new.run_id
     and d.lane_id = new.lane_id and d.stage_generation = new.stage_generation
     and d.status in ('selected','selected_approximate') and d.decision_kind in ('search','baseline');
  if not found then
    raise exception 'EXECUTION_PLAN_UNAVAILABLE' using errcode = '23514';
  end if;
  if v_decision.decision_kind = 'baseline' then
    if v_decision.mode <> 'work' or v_decision.lane_kind <> 'raw'
       or v_decision.plan_digest is not null or v_decision.baseline_contract_digest is null
       or v_decision.baseline_contract_digest is distinct from v_decision.decision_input#>>'{baselineContract,digest}'
       or v_decision.decision_input->>'nodeId' is null
       or jsonb_typeof(v_decision.decision_input#>'{baselineContract,boundNode}') is distinct from 'object'
       or (select count(*) from public.route_bound_nodes n
            where n.workspace_id=new.workspace_id and n.route_binding_id=new.route_binding_id) <> 1
       or not exists (
         select 1 from public.route_bound_nodes n
          where n.workspace_id=new.workspace_id and n.route_binding_id=new.route_binding_id
            and n.node_id=v_decision.decision_input->>'nodeId'
            and n.execution_kind='model'
            and n.bound_node=v_decision.decision_input#>'{baselineContract,boundNode}'
            and n.deadline_at > clock_timestamp()) then
      raise exception 'EXECUTION_BASELINE_NODE_MISMATCH' using errcode = '23514';
    end if;
    update public.jobs q set gate_state='execution'
     where q.workspace_id=new.workspace_id and q.run_id=new.run_id and q.lane_id=new.lane_id
       and q.state='ready' and q.gate_state in ('routing','execution')
       and exists (select 1 from public.runs r where r.workspace_id=q.workspace_id and r.id=q.run_id
         and r.status in ('queued','running'))
       and exists (select 1 from public.run_lanes l where l.workspace_id=q.workspace_id
         and l.run_id=q.run_id and l.id=q.lane_id and l.status in ('queued','running'));
    if not found then raise exception 'EXECUTION_GATE_TRANSITION_DENIED' using errcode = '23514'; end if;
    insert into private.execution_node_jobs(
      workspace_id,route_outbox_id,route_binding_id,route_decision_id,run_id,lane_id,
      stage_generation,node_id,node_ordinal,execution_kind,depends_on,state)
    select new.workspace_id,new.outbox_id,new.route_binding_id,v_decision.route_decision_id,
      new.run_id,new.lane_id,new.stage_generation,n.node_id,0,n.execution_kind,'{}','ready'
      from public.route_bound_nodes n where n.workspace_id=new.workspace_id
       and n.route_binding_id=new.route_binding_id
       and n.node_id=v_decision.decision_input->>'nodeId';
    get diagnostics v_queued_count = row_count;
    if v_queued_count <> 1 then raise exception 'EXECUTION_NODE_SET_MISMATCH' using errcode = '23514'; end if;
    insert into private.execution_node_job_events(
      workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,
      node_id,event_type,lease_fence)
    select j.workspace_id,j.execution_job_id,j.route_binding_id,j.run_id,j.lane_id,
      j.stage_generation,j.node_id,'ready',0
      from private.execution_node_jobs j where j.workspace_id=new.workspace_id
        and j.route_binding_id=new.route_binding_id;
    return new;
  end if;
  if jsonb_typeof(v_decision.decision_input #> '{plan,body,nodes}') is distinct from 'array' then
    raise exception 'EXECUTION_PLAN_UNAVAILABLE' using errcode = '23514';
  end if;

  select jsonb_array_length(v_decision.decision_input #> '{plan,body,nodes}')::integer,
    count(*)::integer
    into v_node_count, v_bound_count
    from public.route_bound_nodes n
   where n.workspace_id = new.workspace_id and n.route_binding_id = new.route_binding_id;
  if v_node_count < 1 or v_node_count <> v_bound_count then
    raise exception 'EXECUTION_NODE_SET_MISMATCH' using errcode = '23514';
  end if;
  if exists (
    select 1
      from jsonb_array_elements(v_decision.decision_input #> '{plan,body,nodes}') p(value)
      left join public.route_bound_nodes n on n.workspace_id = new.workspace_id
        and n.route_binding_id = new.route_binding_id and n.node_id = p.value->>'id'
     where n.node_id is null
        or jsonb_typeof(p.value->'dependsOn') is distinct from 'array'
        or case when jsonb_typeof(p.value->'dependsOn') = 'array' then exists (
          select 1 from jsonb_array_elements(p.value->'dependsOn') dep(value)
          where jsonb_typeof(dep.value) is distinct from 'string'
             or (dep.value #>> '{}') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
        ) else false end
        or case when jsonb_typeof(p.value->'dependsOn') = 'array' then
          (select count(*) from jsonb_array_elements_text(p.value->'dependsOn'))
            <> (select count(distinct value) from jsonb_array_elements_text(p.value->'dependsOn'))
        else false end
        or case when jsonb_typeof(p.value->'dependsOn') = 'array' then exists (
          select 1 from jsonb_array_elements_text(p.value->'dependsOn') dep(value)
          where not exists (
            select 1 from jsonb_array_elements(v_decision.decision_input #> '{plan,body,nodes}') other(value)
            where other.value->>'id' = dep.value
          )
        ) else false end
  ) then
    raise exception 'EXECUTION_PLAN_DEPENDENCY_INVALID' using errcode = '23514';
  end if;
  update public.jobs q set gate_state = 'execution'
   where q.workspace_id = new.workspace_id and q.run_id = new.run_id and q.lane_id = new.lane_id
     and q.state = 'ready' and q.gate_state in ('routing','execution')
     and exists (select 1 from public.runs r where r.workspace_id = q.workspace_id and r.id = q.run_id
       and r.status in ('queued','running'))
     and exists (select 1 from public.run_lanes l where l.workspace_id = q.workspace_id
       and l.run_id = q.run_id and l.id = q.lane_id and l.status in ('queued','running'));
  if not found then raise exception 'EXECUTION_GATE_TRANSITION_DENIED' using errcode = '23514'; end if;

  insert into private.execution_node_jobs(
    workspace_id, route_outbox_id, route_binding_id, route_decision_id, run_id, lane_id,
    stage_generation, node_id, node_ordinal, execution_kind, depends_on, state, reason_code, finished_at
  )
  select new.workspace_id, new.outbox_id, new.route_binding_id, v_decision.route_decision_id,
    new.run_id, new.lane_id, new.stage_generation, n.node_id, n.node_ordinal, n.execution_kind,
    array(select jsonb_array_elements_text(p.value->'dependsOn') order by value collate "C"),
    case when n.execution_kind = 'local' then 'blocked'
      when jsonb_array_length(p.value->'dependsOn') = 0 then 'ready' else 'waiting' end,
    case when n.execution_kind = 'local' then 'LOCAL_RUNTIME_UNAVAILABLE' else null end,
    case when n.execution_kind = 'local' then clock_timestamp() else null end
    from public.route_bound_nodes n
    join jsonb_array_elements(v_decision.decision_input #> '{plan,body,nodes}') p(value)
      on p.value->>'id' = n.node_id
   where n.workspace_id = new.workspace_id and n.route_binding_id = new.route_binding_id
   order by n.node_ordinal;
  get diagnostics v_queued_count = row_count;
  if v_queued_count <> v_node_count then raise exception 'EXECUTION_NODE_SET_MISMATCH' using errcode = '23514'; end if;

  with recursive unavailable(node_id) as (
    select j.node_id from private.execution_node_jobs j
     where j.workspace_id = new.workspace_id and j.route_binding_id = new.route_binding_id
       and j.state = 'blocked'
    union
    select child.node_id from private.execution_node_jobs child
      join unavailable parent on parent.node_id = any(child.depends_on)
     where child.workspace_id = new.workspace_id and child.route_binding_id = new.route_binding_id
       and child.state = 'waiting'
  )
  update private.execution_node_jobs child set state = 'blocked',
    reason_code = 'DEPENDENCY_UNAVAILABLE', finished_at = clock_timestamp()
   where child.workspace_id = new.workspace_id and child.route_binding_id = new.route_binding_id
     and child.state = 'waiting' and child.node_id in (select node_id from unavailable);

  if exists (
    with recursive walks(start_node,current_node,path,cycle) as (
      select j.node_id,j.node_id,array[j.node_id]::text[],false
        from private.execution_node_jobs j
       where j.workspace_id = new.workspace_id and j.route_binding_id = new.route_binding_id
      union all
      select w.start_node,dep.node_id,w.path || dep.node_id,dep.node_id = any(w.path)
        from walks w
        join private.execution_node_jobs current_node on current_node.workspace_id = new.workspace_id
          and current_node.route_binding_id = new.route_binding_id and current_node.node_id = w.current_node
        cross join lateral unnest(current_node.depends_on) dep(node_id)
       where not w.cycle
    ) select 1 from walks where cycle
  ) then raise exception 'EXECUTION_PLAN_CYCLE' using errcode = '23514'; end if;

  insert into private.execution_node_job_events(
    workspace_id, execution_job_id, route_binding_id, run_id, lane_id, stage_generation,
    node_id, event_type, lease_fence, reason_code
  ) select j.workspace_id, j.execution_job_id, j.route_binding_id, j.run_id, j.lane_id,
      j.stage_generation, j.node_id,
      case when j.state = 'blocked' then 'blocked' when j.state = 'ready' then 'ready' else 'queued' end,
      0, j.reason_code
      from private.execution_node_jobs j
     where j.workspace_id = new.workspace_id and j.route_binding_id = new.route_binding_id;
  return new;
end
$$;

create or replace function private.read_execution_node_job(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype; v_run public.runs%rowtype;
  v_binding public.route_bindings%rowtype; v_decision public.route_decisions%rowtype;
  v_plan_node jsonb; v_bound_node jsonb; v_baseline_task text; v_input_digest text;
begin
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_run from public.runs r where r.workspace_id = p_workspace_id and r.id = v_job.run_id for share;
  if not found or v_run.status not in ('queued','running') then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.workspaces w where w.id = p_workspace_id and w.state = 'active')
     or not exists (select 1 from public.memberships m where m.workspace_id = p_workspace_id
       and m.user_id = v_run.user_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l where l.workspace_id = p_workspace_id
       and l.run_id = v_job.run_id and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q where q.workspace_id = p_workspace_id
       and q.run_id = v_job.run_id and q.lane_id = v_job.lane_id
       and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select * into v_binding from public.route_bindings b where b.workspace_id = p_workspace_id
    and b.route_binding_id = v_job.route_binding_id and b.run_id = v_job.run_id
    and b.lane_id = v_job.lane_id and b.stage_generation = v_job.stage_generation for share;
  if not found then raise exception 'ROUTE_BINDING_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_decision from public.route_decisions d where d.workspace_id = p_workspace_id
    and d.route_decision_id = v_job.route_decision_id and d.run_id = v_job.run_id
    and d.lane_id = v_job.lane_id and d.stage_generation = v_job.stage_generation for share;
  if not found or v_decision.status not in ('selected','selected_approximate')
     or v_binding.route_decision_id <> v_decision.route_decision_id then
    raise exception 'ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select n.bound_node into v_bound_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id;
  if v_decision.decision_kind = 'baseline' then
    select i.payload->>'originalText',i.digest into v_baseline_task,v_input_digest
      from public.runs r join public.input_snapshots i
        on i.workspace_id=r.workspace_id and i.id=r.input_id
     where r.workspace_id=p_workspace_id and r.id=v_job.run_id;
    if v_decision.mode <> 'work' or v_decision.lane_kind <> 'raw'
       or v_decision.plan_digest is not null or v_decision.baseline_contract_digest is null
       or v_decision.baseline_contract_digest is distinct from v_decision.decision_input#>>'{baselineContract,digest}'
       or v_decision.decision_input#>>'{baselineContract,workspaceId}' is distinct from p_workspace_id::text
       or v_decision.decision_input#>>'{baselineContract,runId}' is distinct from v_job.run_id::text
       or v_decision.decision_input#>>'{baselineContract,laneId}' is distinct from v_job.lane_id::text
       or v_decision.decision_input#>>'{baselineContract,stageGeneration}' is distinct from v_job.stage_generation::text
       or v_decision.decision_input#>>'{baselineContract,intakeDigest}' is distinct from v_input_digest
       or v_decision.decision_input#>>'{baselineContract,originalTaskDigest}' is distinct from encode(extensions.digest(convert_to(v_baseline_task,'UTF8'),'sha256'),'hex')
       or v_baseline_task is null or length(v_baseline_task)=0
       or octet_length(v_baseline_task) > 16384
       or v_bound_node is distinct from v_decision.decision_input#>'{baselineContract,boundNode}'
       or v_job.execution_kind <> 'model' or cardinality(v_job.depends_on) <> 0 then
      raise exception 'EXECUTION_BASELINE_INPUT_MISMATCH' using errcode = '23514';
    end if;
    return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,
      'routeOutboxId',v_job.route_outbox_id,'routeBindingId',v_job.route_binding_id,
      'routeDecisionId',v_job.route_decision_id,'workspaceId',p_workspace_id,
      'runId',v_job.run_id,'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,
      'nodeId',v_job.node_id,'executionKind',v_job.execution_kind,'dependsOn',to_jsonb(v_job.depends_on),
      'leaseOwner',v_job.lease_owner,'leaseFence',v_job.fence::text,
      'leaseUntilUtc',to_char(v_job.lease_until at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'routeBinding',v_binding.binding_body || jsonb_build_object('digest',v_binding.binding_digest),
      'routeBindingDigest',v_binding.binding_digest,'routeDecisionInput',v_decision.decision_input,
      'routeDecisionDigest',v_decision.route_decision_digest,'baselineContract',v_decision.decision_input->'baselineContract',
      'baselineTaskText',v_baseline_task);
  end if;
  select n.value into v_plan_node from jsonb_array_elements(v_decision.decision_input #> '{plan,body,nodes}') n(value)
   where n.value->>'id' = v_job.node_id;
  if v_bound_node is null or v_plan_node is null or v_plan_node->'dependsOn' is distinct from to_jsonb(v_job.depends_on) then
    raise exception 'EXECUTION_NODE_INPUT_MISMATCH' using errcode = '23514';
  end if;
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,
    'routeOutboxId',v_job.route_outbox_id,'routeBindingId',v_job.route_binding_id,
    'routeDecisionId',v_job.route_decision_id,
    'workspaceId',p_workspace_id,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'stageGeneration',v_job.stage_generation,'nodeId',v_job.node_id,'executionKind',v_job.execution_kind,
    'dependsOn',to_jsonb(v_job.depends_on),
    'leaseOwner',v_job.lease_owner,'leaseFence',v_job.fence::text,
    'leaseUntilUtc',to_char(v_job.lease_until at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'routeBinding',v_binding.binding_body || jsonb_build_object('digest',v_binding.binding_digest),
    'routeBindingDigest',v_binding.binding_digest,
    'routeDecisionInput',v_decision.decision_input,'routeDecisionDigest',v_decision.route_decision_digest,
    'planNode',v_plan_node);
end
$$;

create or replace function private.issue_execution_send_permit_with_endpoint(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_lease_fence bigint,
  p_attempt_id uuid,p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_attempt private.execution_attempts%rowtype;
  v_fit private.execution_attempt_token_fit_v2%rowtype;
  v_binding public.route_bindings%rowtype;
  v_selection private.calibrated_route_selections_v2%rowtype;
  v_option jsonb;
  v_request jsonb;
  v_route_fit jsonb;
  v_cost jsonb;
  v_decision public.route_decisions%rowtype;
  v_baseline jsonb;
  v_route_cost jsonb;
  v_route_fit_evidence jsonb;
  v_effective_binding jsonb;
  v_node jsonb;
  v_option_id text;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.request_proof_digest = p_request_proof_digest;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select * into v_fit from private.execution_attempt_token_fit_v2 f
   where f.workspace_id = p_workspace_id and f.attempt_id = p_attempt_id
     and f.legacy_request_proof_digest = p_request_proof_digest;
  select * into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_attempt.route_binding_id;
  if not found or v_fit.workspace_id is null then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  if v_binding.binding_body->>'mode'='work' and v_binding.binding_body->>'lane'='raw' then
    select d.* into v_decision from public.route_decisions d
     where d.workspace_id=p_workspace_id and d.route_decision_id=v_binding.route_decision_id
       and d.run_id=v_attempt.run_id and d.lane_id=v_attempt.lane_id
       and d.stage_generation=v_attempt.stage_generation for share;
    v_baseline := v_decision.decision_input->'baselineContract';
    v_route_cost := v_decision.decision_input->'costEnvelope';
    v_route_fit_evidence := v_decision.decision_input->'tokenFitEvidence';
    v_effective_binding := v_decision.decision_input->'effectiveRouteBinding';
    select n.bound_node into v_node from public.route_bound_nodes n
     where n.workspace_id=p_workspace_id and n.route_binding_id=v_binding.route_binding_id
       and n.run_id=v_attempt.run_id and n.lane_id=v_attempt.lane_id
       and n.stage_generation=v_attempt.stage_generation and n.node_id=v_fit.request_proof_body->>'nodeId';
    if not found or v_decision.decision_kind<>'baseline' or v_decision.status<>'selected'
       or v_decision.mode<>'work' or v_decision.lane_kind<>'raw' or v_decision.plan_digest is not null
       or v_decision.route_decision_digest is distinct from v_binding.route_decision_digest
       or v_fit.request_proof_body->>'workspaceId' is distinct from p_workspace_id::text
       or v_fit.request_proof_body->>'attemptId' is distinct from p_attempt_id::text
       or v_fit.request_proof_body->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or v_decision.baseline_contract_digest is distinct from v_baseline->>'digest'
       or v_baseline->>'digest' is distinct from v_binding.binding_body->>'baselineContractDigest'
       or v_baseline->>'runId' is distinct from v_attempt.run_id::text
       or v_baseline->>'laneId' is distinct from v_attempt.lane_id::text
       or v_baseline->>'stageGeneration' is distinct from v_attempt.stage_generation::text
       or v_node is distinct from v_baseline->'boundNode'
       or v_node->>'nodeId' is distinct from v_fit.request_proof_body->>'nodeId'
       or v_node->>'deploymentRevisionId' is distinct from v_fit.request_proof_body->>'deploymentRevisionId'
       or v_node->>'adapterRevision' is distinct from v_fit.request_proof_body->>'adapterRevision'
       or v_node->>'credentialEpoch' is distinct from v_fit.request_proof_body->>'credentialEpoch'
       or v_node->>'grantRef' is distinct from v_baseline#>>'{routeAuthority,bindingId}'
       or v_route_cost->>'digest' is distinct from v_decision.decision_input->>'routeCostEnvelopeDigest'
       or v_route_cost->>'digest' is distinct from v_baseline->>'routeCostEvidenceDigest'
       or v_route_cost->>'effectiveRouteBindingDigest' is distinct from v_decision.decision_input->>'effectiveRouteBindingDigest'
       or v_effective_binding->>'id' is distinct from v_baseline#>>'{routeAuthority,bindingId}'
       or v_effective_binding->>'deploymentRevisionId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,deploymentRevisionId}'
       or v_effective_binding->>'endpointConfigId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,endpointConfigId}'
       or v_effective_binding->>'upstreamRouteId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,upstreamRouteId}'
       or v_effective_binding->>'effectiveRegionScope' is distinct from v_baseline#>>'{routeAuthority,routeBinding,effectiveRegionScope}'
       or v_effective_binding->>'payerRef' is distinct from v_baseline#>>'{routeAuthority,routeBinding,payerRef}'
       or v_effective_binding->>'tariffRevisionId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,tariffRevisionId}'
       or v_effective_binding->>'credentialHandleId' is distinct from v_baseline#>>'{routeAuthority,credentialHandle,id}'
       or v_effective_binding->>'credentialEpoch' is distinct from v_baseline#>>'{routeAuthority,credentialHandle,epoch}'
       or v_effective_binding->>'configDigest' is distinct from v_baseline#>>'{routeAuthority,routeBinding,configDigest}'
       or v_effective_binding->>'policyRevisionId' is distinct from v_baseline#>>'{routeAuthority,routeBinding,policyRevisionId}'
       or v_effective_binding->>'dataPolicyDigest' is distinct from v_baseline#>>'{routeAuthority,routeBinding,dataPolicyDigest}'
       or v_route_fit_evidence->>'digest' is distinct from v_decision.decision_input->>'tokenFitEvidenceDigest'
       or v_route_fit_evidence->>'digest' is distinct from v_route_cost->>'tokenFitEvidenceDigest'
       or v_route_fit_evidence->>'requestPayloadDigest' is distinct from v_fit.request_proof_body->>'requestPayloadDigest'
       or v_route_fit_evidence->>'inputTokenUpperBound' is distinct from v_fit.request_proof_body->>'inputTokenUpperBound'
       or v_route_fit_evidence->>'reservedOutputTokens' is distinct from v_fit.request_proof_body->>'reservedOutputTokens'
       or v_route_fit_evidence->>'contextWindowTokens' is distinct from v_fit.request_proof_body->>'contextWindowTokens'
       or v_route_fit_evidence->>'profileDigest' is distinct from v_fit.profile_digest
       or (v_route_cost->>'validUntilUtc')::timestamptz <= clock_timestamp()
       or (v_route_fit_evidence->>'validUntilUtc')::timestamptz <= clock_timestamp()
       or (v_route_cost->>'dispatchMustFinishByUtc')::timestamptz <= clock_timestamp()
       or v_attempt.deadline_at > (v_route_cost->>'dispatchMustFinishByUtc')::timestamptz
       or v_attempt.deadline_at > (v_route_cost->>'validUntilUtc')::timestamptz
       or v_attempt.deadline_at > (v_route_fit_evidence->>'validUntilUtc')::timestamptz then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
    return private.issue_execution_send_permit_with_execution_fit_v2(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id,p_request_proof_digest);
  end if;
  select * into v_selection from private.calibrated_route_selections_v2 s
   where s.workspace_id = p_workspace_id and s.route_decision_id = v_binding.route_decision_id
     and s.route_binding_id = v_binding.route_binding_id;
  if not found or v_selection.calibrated_binding->>'digest' is distinct from v_selection.calibrated_binding_digest
     or v_selection.calibrated_binding->'allocationBinding'->>'digest' is distinct from v_binding.binding_digest
     or (v_selection.calibrated_binding->'allocationBinding' - 'digest') is distinct from v_binding.binding_body
     or v_selection.calibrated_decision->'routeDecision'->>'status' not in ('selected','selected_approximate')
     or v_selection.calibrated_decision->>'digest' is distinct from v_selection.calibrated_binding->>'calibratedRouteDecisionDigest'
     or v_fit.request_proof_body->>'workspaceId' is distinct from p_workspace_id::text
     or v_fit.request_proof_body->>'attemptId' is distinct from p_attempt_id::text
     or v_fit.request_proof_body->>'routeBindingDigest' is distinct from v_binding.binding_digest then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select assignment.value->>'optionId' into v_option_id
    from jsonb_array_elements(v_selection.calibrated_decision->'routeDecision'->'assignments') assignment(value)
   where assignment.value->>'nodeId' = v_fit.request_proof_body->>'nodeId';
  if v_option_id is null then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select route.value into v_option
    from jsonb_array_elements(v_selection.calibrated_search_input->'routeInput'->'routes') route(value)
   where route.value->>'optionId' = v_option_id
     and route.value->>'nodeId' = v_fit.request_proof_body->>'nodeId'
     and route.value->>'executionKind' = 'model';
  select request.value into v_request
    from jsonb_array_elements(v_selection.calibrated_search_input->'requestBindings') request(value)
   where request.value->>'optionId' = v_option_id;
  -- Route assignments are ordered by node id, so bind the fit profile through the
  -- exact request tuple rather than relying on assignment array position.
  if v_request is not null then
    select fit.value into v_route_fit
      from jsonb_array_elements(v_selection.calibrated_search_input->'tokenFitEvidence') fit(value)
     where fit.value->>'nodeId' = v_request->>'nodeId'
       and fit.value->>'routeRevision' = v_request->>'routeRevision'
       and fit.value->>'adapterRevision' = v_request->>'adapterRevision'
       and fit.value->>'deploymentRevisionId' = v_request->>'deploymentRevisionId'
       and fit.value->>'requestPayloadDigest' = v_request->>'requestPayloadDigest'
       and fit.value->>'profileDigest' = v_request->>'profileDigest';
  end if;
  select envelope.value into v_cost
    from jsonb_array_elements(v_selection.calibrated_search_input->'costEnvelopes') envelope(value)
   where envelope.value->>'optionId' = v_option_id;
  if v_option is null or v_request is null or v_route_fit is null or v_cost is null
     or not (v_selection.token_fit_evidence_digests @> array[v_route_fit->>'digest'])
     or not (v_selection.cost_envelope_digests @> array[v_cost->>'digest'])
     or v_request->>'nodeId' is distinct from v_fit.request_proof_body->>'nodeId'
     or v_request->>'routeRevision' is distinct from v_fit.request_proof_body->>'routeRevision'
     or v_request->>'adapterRevision' is distinct from v_fit.request_proof_body->>'adapterRevision'
     or v_request->>'deploymentRevisionId' is distinct from v_fit.request_proof_body->>'deploymentRevisionId'
     or v_request->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_request->>'requestPayloadDigest' is distinct from v_fit.request_proof_body->>'requestPayloadDigest'
     or v_request->>'profileDigest' is distinct from v_fit.profile_digest
     or v_route_fit->>'profileDigest' is distinct from v_fit.profile_digest
     or v_route_fit->>'requestPayloadDigest' is distinct from v_fit.request_proof_body->>'requestPayloadDigest'
     or v_route_fit->>'tokenizerRevision' is distinct from v_fit.profile_body->>'tokenizerRevision'
     or v_route_fit->>'policyDigest' is distinct from v_fit.evidence_body->>'policyDigest'
     or v_route_fit->>'calibrationDigest' is distinct from v_fit.evidence_body->>'calibrationDigest'
     or v_route_fit->>'modalityProfileDigest' is distinct from v_fit.evidence_body->>'modalityProfileDigest'
     or v_route_fit->'modalityKinds' is distinct from v_fit.evidence_body->'modalityKinds'
     or v_route_fit->>'localInputTokenEstimate' is distinct from v_fit.evidence_body->>'localInputTokenEstimate'
     or v_route_fit->>'maximumObservedPositiveErrorTokens' is distinct from v_fit.evidence_body->>'maximumObservedPositiveErrorTokens'
     or v_route_fit->>'maximumObservedPositiveErrorPpm' is distinct from v_fit.evidence_body->>'maximumObservedPositiveErrorPpm'
     or v_route_fit->>'appliedSafetyMarginTokens' is distinct from v_fit.evidence_body->>'appliedSafetyMarginTokens'
     or v_route_fit->>'inputTokenUpper' is distinct from v_fit.request_proof_body->>'inputTokenUpperBound'
     or v_route_fit->>'maxInputTokens' is distinct from v_fit.request_proof_body->>'maxInputTokens'
     or v_route_fit->>'outputTokenUpper' is distinct from v_fit.request_proof_body->>'reservedOutputTokens'
     or v_route_fit->>'reservedOutputTokens' is distinct from v_fit.request_proof_body->>'reservedOutputTokens'
     or v_route_fit->>'maxOutputTokens' is distinct from v_fit.request_proof_body->>'maxOutputTokens'
     or v_route_fit->>'contextTokenLimit' is distinct from v_fit.request_proof_body->>'contextWindowTokens'
     or v_cost->>'tokenFitEvidenceDigest' is distinct from v_route_fit->>'digest'
     or v_cost->>'optionId' is distinct from v_option_id
     or v_cost->>'nodeId' is distinct from v_request->>'nodeId'
     or v_cost->>'routeRevision' is distinct from v_request->>'routeRevision'
     or v_cost->>'adapterRevision' is distinct from v_request->>'adapterRevision'
     or v_cost->>'deploymentRevisionId' is distinct from v_request->>'deploymentRevisionId'
     or v_cost->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_cost->>'planDigest' is distinct from v_selection.calibrated_decision->'routeInput'->'plan'->>'digest'
     or (v_cost->>'validUntilUtc')::timestamptz <= clock_timestamp()
     or (v_route_fit->>'validUntilUtc')::timestamptz <= clock_timestamp()
     or (v_cost->>'dispatchMustFinishByUtc')::timestamptz <= clock_timestamp()
     or v_attempt.deadline_at > (v_cost->>'dispatchMustFinishByUtc')::timestamptz
     or v_attempt.deadline_at > (v_cost->>'validUntilUtc')::timestamptz
     or v_attempt.deadline_at > (v_route_fit->>'validUntilUtc')::timestamptz then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  return private.issue_execution_send_permit_with_execution_fit_v2(
    p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id,p_request_proof_digest);
end
$$;
create or replace function private.issue_execution_send_permit(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_source_receipt jsonb;
  v_source_kind text;
  v_now timestamptz;
  v_expiry timestamptz;
  v_permit_id uuid;
  v_event_seq integer;
  v_allocation_count integer;
  v_ready_allocation_count integer;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  -- Match the established lock order: node lease, attempt, then source rows.
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update;
  if not found or v_attempt.dispatch_state <> 'prepared'
     or v_attempt.content_state <> 'none' or v_attempt.settlement_state <> 'unstarted'
     or v_attempt.finished_at is not null or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_digest <> p_request_proof_digest
     or exists (select 1 from private.execution_send_permits p
       where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if not exists (select 1 from public.workspaces w
       where w.id = p_workspace_id and w.state = 'active')
     or not exists (select 1 from public.runs r
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id
         and r.status in ('queued','running'))
     or not exists (select 1 from public.memberships m join public.runs r
       on r.workspace_id = m.workspace_id and r.user_id = m.user_id
       where m.workspace_id = p_workspace_id and r.id = v_job.run_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = p_workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select b.* into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_job.route_binding_id
     and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
     and b.stage_generation = v_job.stage_generation for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_job.route_decision_id
     and d.run_id = v_job.run_id and d.lane_id = v_job.lane_id
     and d.stage_generation = v_job.stage_generation for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id for share;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind not in ('search','baseline')
     or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_node.execution_kind <> 'model'
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_binding.binding_digest
     or v_attempt.request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_binding.binding_body->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from coalesce(v_decision.decision_input->>'dataPolicyDigest',v_decision.decision_input#>>'{baselineContract,boundNode,dataPolicyDigest}')
     or v_attempt.request_proof_body->>'dataClassificationDigest' is distinct from v_node.bound_node->>'dataClassificationDigest'
     or v_attempt.request_proof_body->'requiredDataClasses' is distinct from v_node.bound_node->'requiredDataClasses'
     or (v_decision.decision_kind='search' and not exists (
       select 1 from jsonb_array_elements(
         case when jsonb_typeof(v_decision.decision_input->'classificationReceipts') = 'array'
           then v_decision.decision_input->'classificationReceipts' else '[]'::jsonb end
       ) receipt(value)
        where receipt.value->>'nodeId' = v_job.node_id
          and receipt.value#>>'{receipt,dataClassificationDigest}' = v_attempt.request_proof_body->>'dataClassificationDigest'
          and receipt.value#>'{receipt,requiredDataClasses}' = v_attempt.request_proof_body->'requiredDataClasses'
          and receipt.value#>>'{receipt,schemaVersion}' = '1'
          and receipt.value#>>'{receipt,taxonomyRevision}' = 'noitra-data-taxonomy-v1'
          and receipt.value#>>'{receipt,classifierRevision}' = 'noitra-provider-text-rules-v1'
          and private.is_canonical_data_class_set_v1(receipt.value#>'{receipt,requiredDataClasses}')
     ))
     or (v_decision.decision_kind='baseline' and (
       v_decision.decision_input#>>'{baselineContract,classificationReceipt,dataClassificationDigest}' is distinct from v_attempt.request_proof_body->>'dataClassificationDigest'
       or v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}' is distinct from v_attempt.request_proof_body->'requiredDataClasses'
       or v_decision.decision_input#>>'{baselineContract,classificationReceipt,schemaVersion}' is distinct from '1'
       or v_decision.decision_input#>>'{baselineContract,classificationReceipt,taxonomyRevision}' is distinct from 'noitra-data-taxonomy-v1'
       or v_decision.decision_input#>>'{baselineContract,classificationReceipt,classifierRevision}' is distinct from 'noitra-provider-text-rules-v1'
       or not private.is_canonical_data_class_set_v1(v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}')
     ))
     or not private.is_canonical_data_class_set_v1(v_attempt.request_proof_body->'requiredDataClasses')
     or not private.is_canonical_data_class_set_v1(v_node.bound_node->'allowedDataClasses')
     or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
       where c.value not in ('credential_material','financial_data','health_data','personal_data','security_sensitive','workspace_private')
          or not (v_node.bound_node->'allowedDataClasses' ? c.value)) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_source_kind := v_attempt.request_proof_body->>'credentialSourceKind';
  if v_source_kind = 'byok_entitlement' then
    v_source_receipt := private.read_execution_byok_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    if v_source_receipt->>'attemptId' is distinct from p_attempt_id::text
       or v_source_receipt->>'workerId' is distinct from p_worker::text
       or v_source_receipt->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or v_source_receipt#>>'{currentByokSource,routeBinding,dataPolicyDigest}'
         is distinct from v_attempt.request_proof_body->>'dataPolicyDigest' then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
  elsif v_source_kind = 'managed_pool_grant' then
    v_source_receipt := private.read_execution_managed_grant_authority_source(
      p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id);
    if v_source_receipt->>'attemptId' is distinct from p_attempt_id::text
       or v_source_receipt->>'workerId' is distinct from p_worker::text
       or v_source_receipt->>'routeBindingDigest' is distinct from v_binding.binding_digest
       or jsonb_typeof(v_source_receipt#>'{currentManagedGrantSource,grant,allowedDataClasses}') is distinct from 'array'
       or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
         where not (v_source_receipt#>'{currentManagedGrantSource,grant,allowedDataClasses}' ? c.value)) then
      return jsonb_build_object('schemaVersion',1,'outcome','denied');
    end if;
  else
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select count(*)::integer into v_allocation_count
    from public.route_bound_node_allocations a
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
  select count(*)::integer into v_ready_allocation_count
    from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id
      and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
      and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
      and h.resource_unit = a.resource_unit
    join public.reservations r on r.workspace_id = h.workspace_id
      and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
      and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
      and r.resource_unit = h.resource_unit
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     and r.state = 'held';
  if v_allocation_count < 1 or v_allocation_count <> v_ready_allocation_count then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if v_job.lease_until <= v_now or v_attempt.deadline_at <= v_now
     or v_node.deadline_at <= v_now then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;
  v_expiry := least(v_now + interval '2 seconds', v_attempt.deadline_at, v_node.deadline_at);
  if v_expiry <= v_now then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  v_permit_id := gen_random_uuid();
  insert into private.execution_send_permits(
    workspace_id,permit_id,attempt_id,run_id,lane_id,route_binding_id,stage_generation,
    node_id,attempt_ordinal,worker_id,lease_fence,request_proof_digest,route_binding_digest,
    issued_at,expires_at
  ) values (
    p_workspace_id,v_permit_id,p_attempt_id,v_job.run_id,v_job.lane_id,v_job.route_binding_id,
    v_job.stage_generation,v_job.node_id,v_attempt.attempt_ordinal,p_worker,p_lease_fence,
    v_attempt.request_proof_digest,v_attempt.route_binding_digest,v_now,v_expiry
  );
  update private.execution_attempts set dispatch_state = 'send_permitted',
    settlement_state = 'reserved',updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and dispatch_state = 'prepared' and settlement_state = 'unstarted';
  if not found then raise exception 'EXECUTION_ATTEMPT_STATE_CHANGED' using errcode = '40001'; end if;

  insert into private.execution_permit_events(workspace_id,permit_id,attempt_id,state)
    values (p_workspace_id,v_permit_id,p_attempt_id,'issued');
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'send_permitted','send_permitted','none','reserved');

  return jsonb_build_object('schemaVersion',1,'outcome','issued','permit',jsonb_build_object(
    'schemaVersion',1,'permitId',v_permit_id,'attemptId',p_attempt_id,
    'workspaceId',p_workspace_id,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'nodeId',v_job.node_id,'bindingGeneration',v_job.stage_generation,
    'attemptOrdinal',v_attempt.attempt_ordinal,'workerId',p_worker,
    'leaseFence',v_job.fence::text,'requestProofDigest',v_attempt.request_proof_digest,
    'routeBindingDigest',v_attempt.route_binding_digest,'state','issued',
    'issuedAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAtUtc',to_char(v_expiry at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
end
$$;
create or replace function private.read_execution_model_identity_source(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_MODEL_IDENTITY_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select jsonb_build_object('schemaVersion',1,'workerId',p_worker,
    'workspaceId',v_job.workspace_id,'executionJobId',v_job.execution_job_id,
    'routeBindingId',binding.route_binding_id,'routeBindingDigest',binding.binding_digest,
    'runId',v_job.run_id,'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,
    'nodeId',v_job.node_id,'leaseFence',v_job.fence::text,
    'deploymentRevisionId',deployment.id,'providerId',deployment.registry_provider_id,
    'modelIdentityId',deployment.model_identity_id,'requestedModelId',deployment.model_id)
    into v_source
    from public.route_bindings binding
    join public.route_bound_nodes node on node.workspace_id=binding.workspace_id
      and node.route_binding_id=binding.route_binding_id and node.run_id=binding.run_id
      and node.lane_id=binding.lane_id and node.stage_generation=binding.stage_generation
      and node.node_id=v_job.node_id and node.execution_kind='model'
    join public.route_decisions decision on decision.workspace_id=binding.workspace_id
      and decision.route_decision_id=binding.route_decision_id and decision.run_id=binding.run_id
      and decision.lane_id=binding.lane_id and decision.stage_generation=binding.stage_generation
      and decision.status in ('selected','selected_approximate')

    join public.deployment_revisions deployment on deployment.id=node.deployment_revision_id
      and deployment.registry_provider_id is not null and deployment.model_identity_id is not null
      and deployment.model_id is not null and deployment.lifecycle_state in ('verified','active')
      and deployment.valid_until > clock_timestamp()
   where binding.workspace_id=v_job.workspace_id and binding.route_binding_id=v_job.route_binding_id
     and binding.run_id=v_job.run_id and binding.lane_id=v_job.lane_id
     and binding.stage_generation=v_job.stage_generation
     and ((decision.decision_kind='search' and decision.plan_digest is not null)
       or (decision.decision_kind='baseline' and decision.mode='work' and decision.lane_kind='raw'
         and decision.plan_digest is null
         and decision.baseline_contract_digest=decision.decision_input#>>'{baselineContract,digest}'
         and decision.decision_input#>'{baselineContract,boundNode}'=node.bound_node));
  if v_source is null then
    raise exception 'EXECUTION_MODEL_IDENTITY_SOURCE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return v_source;
end
$$;
create or replace function private.read_execution_byok_authority_source(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_fence bigint,
  p_attempt_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_quote public.quotes%rowtype;
  v_mode text;
  v_pinned_authority jsonb;
  v_pinned_byok jsonb;
  v_operation text;
  v_current_source jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 or p_attempt_id is null then
    raise exception 'INVALID_EXECUTION_BYOK_AUTHORITY_REQUEST' using errcode = 'P0001';
  end if;

  select * into v_job
    from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id = v_job.workspace_id and r.id = v_job.run_id for share;
  if not found or v_run.status not in ('queued','running')
     or not exists (select 1 from public.workspaces w
       where w.id = v_job.workspace_id and w.state = 'active')
     or not exists (select 1 from public.memberships m
       where m.workspace_id = v_job.workspace_id and m.user_id = v_run.user_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = v_job.workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = v_job.workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = v_job.workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select * into v_node from public.route_bound_nodes n
   where n.workspace_id = v_job.workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_node.execution_kind <> 'model'
     or v_node.credential_source_kind <> 'byok_entitlement'
     or v_node.grant_ref is null or v_node.deployment_revision_id is null
     or v_node.credential_epoch is null then
    raise exception 'EXECUTION_BYOK_NODE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = v_job.workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_fence
   for share;
  if not found or v_attempt.content_state <> 'none'
     or not (
       (v_attempt.dispatch_state = 'prepared' and v_attempt.settlement_state = 'unstarted')
       or (v_attempt.dispatch_state = 'send_permitted' and v_attempt.settlement_state = 'reserved'
         and exists (select 1 from private.execution_send_permits p
           where p.workspace_id = v_attempt.workspace_id and p.attempt_id = v_attempt.attempt_id
             and p.worker_id = p_worker and p.lease_fence = p_fence and p.state = 'consumed'
             and p.request_proof_digest = v_attempt.request_proof_digest
             and p.route_binding_digest = v_attempt.route_binding_digest
             and p.consumed_at is not null)))
     or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_body->>'credentialSourceKind' <> 'byok_entitlement'
     or v_attempt.request_proof_body->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_attempt.request_proof_body->>'credentialEpoch' <> v_node.credential_epoch::text
     or v_attempt.request_proof_body->>'deploymentRevisionId' <> v_node.deployment_revision_id::text
     or v_attempt.request_proof_body->>'attemptId' <> p_attempt_id::text
     or v_attempt.request_proof_body->>'workspaceId' <> v_job.workspace_id::text
     or v_attempt.request_proof_body->>'runId' <> v_job.run_id::text
     or v_attempt.request_proof_body->>'laneId' <> v_job.lane_id::text
     or v_attempt.request_proof_body->>'nodeId' <> v_job.node_id
     or v_attempt.request_proof_body->>'bindingGeneration' <> v_job.stage_generation::text
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_attempt.route_binding_digest then
    raise exception 'EXECUTION_BYOK_ATTEMPT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id = v_run.workspace_id and q.id = v_run.quote_id
     and q.user_id = v_run.user_id and q.consumed_run_id = v_run.id
   for share;
  if not found then raise exception 'EXECUTION_QUOTE_UNAVAILABLE' using errcode = 'P0001'; end if;
  v_mode := case v_run.kind when 'work' then 'work' when 'war_soul' then 'war_soul' when 'war_noitra' then 'war_noitra' else null end;
  v_pinned_authority := v_quote.pins->'routeAuthoritySource';
  if v_mode is null or jsonb_typeof(v_pinned_authority) is distinct from 'object'
     or v_pinned_authority->>'workspaceId' is distinct from v_run.workspace_id::text
     or v_pinned_authority->>'ownerId' is distinct from v_run.user_id::text
     or v_pinned_authority#>>'{routePins,mode}' is distinct from v_mode
     or jsonb_typeof(v_pinned_authority->'byokSources') is distinct from 'array'
     or jsonb_array_length(v_pinned_authority->'byokSources') <> 1
     or v_pinned_authority#>>'{routePins,baseline,credentialHandleId}' is null
     or v_pinned_authority#>>'{routePins,baseline,deploymentRevisionId}' <> v_node.deployment_revision_id::text
     or v_pinned_authority#>>'{routePins,baseline,credentialEpoch}' <> v_node.credential_epoch::text then
    raise exception 'EXECUTION_BYOK_QUOTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select source.value into v_pinned_byok
    from jsonb_array_elements(v_pinned_authority->'byokSources') source(value)
   where source.value->>'bindingId' = v_node.grant_ref::text
     and source.value->>'workspaceId' = v_run.workspace_id::text
     and source.value->>'ownerId' = v_run.user_id::text;
  if v_pinned_byok is null
     or v_pinned_byok->>'operation' is distinct from v_node.bound_node->>'operation'
     or v_pinned_byok#>>'{routeBinding,deploymentRevisionId}' <> v_node.deployment_revision_id::text
     or v_pinned_byok#>>'{credentialHandle,id}' <> v_pinned_authority#>>'{routePins,baseline,credentialHandleId}'
     or v_pinned_byok#>>'{credentialHandle,epoch}' <> v_node.credential_epoch::text then
    raise exception 'EXECUTION_BYOK_ROUTE_NOT_QUOTE_PINNED' using errcode = 'P0001';
  end if;

  select b.operation into v_operation
    from public.registry_effective_route_bindings b
   where b.workspace_id = v_run.workspace_id and b.binding_id = v_node.grant_ref
     and b.owner_id = v_run.user_id and b.deployment_revision_id = v_node.deployment_revision_id
     and b.credential_epoch = v_node.credential_epoch
     and b.credential_handle_id = (v_pinned_authority#>>'{routePins,baseline,credentialHandleId}')::uuid;
  if v_operation is null or v_operation <> v_pinned_byok->>'operation'
     or v_attempt.request_proof_body->>'operation' is distinct from v_operation then
    raise exception 'EXECUTION_BYOK_OPERATION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_current_source := private.read_byok_route_authority_source(
    v_run.user_id, v_run.workspace_id, v_node.grant_ref, v_operation);
  if v_current_source->>'bindingId' is distinct from v_pinned_byok->>'bindingId'
     or v_current_source->>'operation' is distinct from v_pinned_byok->>'operation'
     or v_current_source->'routeBinding' is distinct from v_pinned_byok->'routeBinding'
     or v_current_source->'entitlement'->>'id' is distinct from v_pinned_byok->'entitlement'->>'id'
     or v_current_source->'entitlement'->>'evidenceDigest' is distinct from v_pinned_byok->'entitlement'->>'evidenceDigest'
     or v_current_source->'credentialHandle'->>'id' is distinct from v_pinned_byok->'credentialHandle'->>'id'
     or v_current_source->'credentialHandle'->>'epoch' is distinct from v_pinned_byok->'credentialHandle'->>'epoch'
     or v_attempt.request_proof_body->>'providerId' is distinct from v_current_source->>'providerId'
     or v_attempt.request_proof_body->>'modelIdentityId' is distinct from v_current_source->>'modelIdentityId'
     or v_attempt.request_proof_body->>'requestedModelId' is distinct from v_current_source->>'requestedModelId'
     or v_attempt.request_proof_body->>'endpointConfigDigest' is distinct from v_current_source->'routeBinding'->>'configDigest' then
    raise exception 'EXECUTION_BYOK_SOURCE_MISMATCH' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'schemaVersion', 1,
    'checkedAtUtc', v_current_source->>'capturedAtUtc',
    'workerId', p_worker,
    'workspaceId', v_job.workspace_id,
    'executionJobId', v_job.execution_job_id,
    'routeBindingId', v_job.route_binding_id,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'stageGeneration', v_job.stage_generation,
    'nodeId', v_job.node_id,
    'leaseFence', v_job.fence::text,
    'leaseUntilUtc', v_job.lease_until,
    'attemptId', v_attempt.attempt_id,
    'attemptOrdinal', v_attempt.attempt_ordinal,
    'routeBindingDigest', v_attempt.route_binding_digest,
    'mode', v_mode,
    'routeAdmissionPins', v_quote.pins->'routeAdmissionPins',
    'routeAuthoritySource', v_pinned_authority,
    'requestProofBody', v_attempt.request_proof_body,
    'currentByokSource', v_current_source
  );
end
$$;
create or replace function private.consume_execution_send_permit(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_permit_id uuid,
  p_attempt_id uuid,
  p_request_proof_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_permit private.execution_send_permits%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_node public.route_bound_nodes%rowtype;
  v_allocation record;
  v_allocation_count integer := 0;
  v_ready_allocation_count integer := 0;
  v_event_seq integer;
  v_now timestamptz;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_permit_id is null
     or p_attempt_id is null or p_request_proof_digest is null
     or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  -- Lock ordering follows preparation: node lease, attempt, then permit.
  select j.* into v_job
    from private.execution_node_jobs j
    join private.execution_attempts a on a.workspace_id = j.workspace_id
      and a.route_binding_id = j.route_binding_id and a.run_id = j.run_id
      and a.lane_id = j.lane_id and a.stage_generation = j.stage_generation
      and a.node_id = j.node_id
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
     and j.execution_kind = 'model' and a.attempt_id = p_attempt_id
     and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update of j;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_lease_fence or v_job.lease_until <= clock_timestamp() then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.node_id = v_job.node_id and a.worker_id = p_worker and a.lease_fence = p_lease_fence
   for update;
  if not found or v_attempt.dispatch_state <> 'send_permitted'
     or v_attempt.content_state <> 'none' or v_attempt.settlement_state <> 'unstarted'
     or v_attempt.finished_at is not null or v_attempt.deadline_at <= clock_timestamp()
     or v_attempt.request_proof_digest <> p_request_proof_digest then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select p.* into v_permit from private.execution_send_permits p
   where p.workspace_id = p_workspace_id and p.permit_id = p_permit_id
     and p.attempt_id = p_attempt_id
   for update;
  if not found or v_permit.state <> 'issued'
     or v_permit.worker_id <> p_worker or v_permit.lease_fence <> p_lease_fence
     or v_permit.request_proof_digest <> p_request_proof_digest
     or v_permit.run_id <> v_job.run_id or v_permit.lane_id <> v_job.lane_id
     or v_permit.route_binding_id <> v_job.route_binding_id
     or v_permit.stage_generation <> v_job.stage_generation or v_permit.node_id <> v_job.node_id
     or v_permit.attempt_ordinal <> v_attempt.attempt_ordinal
     or v_permit.route_binding_digest <> v_attempt.route_binding_digest
     or v_permit.expires_at <= clock_timestamp()
     or v_permit.expires_at > v_attempt.deadline_at then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_now := clock_timestamp();
  if v_permit.issued_at > v_now or v_permit.expires_at <= v_now
     or not exists (select 1 from public.workspaces w
       where w.id = p_workspace_id and w.state = 'active')
     or not exists (select 1 from public.runs r
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id
         and r.status in ('queued','running'))
     or not exists (select 1 from public.memberships m join public.runs r
       on r.workspace_id = m.workspace_id and r.user_id = m.user_id
       where m.workspace_id = p_workspace_id and r.id = v_job.run_id and m.state = 'active')
     or not exists (select 1 from public.run_lanes l
       where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id
         and l.id = v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q
       where q.workspace_id = p_workspace_id and q.run_id = v_job.run_id
         and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select b.* into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_job.route_binding_id
     and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
     and b.stage_generation = v_job.stage_generation
   for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_job.route_decision_id
     and d.run_id = v_job.run_id and d.lane_id = v_job.lane_id
     and d.stage_generation = v_job.stage_generation
   for share;
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  select n.* into v_node from public.route_bound_nodes n
   where n.workspace_id = p_workspace_id and n.route_binding_id = v_job.route_binding_id
     and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
     and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id
   for share;
  if not found or v_binding.binding_digest <> v_attempt.route_binding_digest
     or v_permit.route_binding_digest <> v_binding.binding_digest
     or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind not in ('search','baseline')
     or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_node.execution_kind <> 'model'
     or v_attempt.request_proof_body->>'routeBindingDigest' <> v_binding.binding_digest
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from v_binding.binding_body->>'dataPolicyDigest'
     or v_attempt.request_proof_body->>'dataPolicyDigest' is distinct from coalesce(v_decision.decision_input->>'dataPolicyDigest',v_decision.decision_input#>>'{baselineContract,boundNode,dataPolicyDigest}')
     or v_attempt.request_proof_body->>'dataClassificationDigest' is distinct from v_node.bound_node->>'dataClassificationDigest'
     or v_attempt.request_proof_body->'requiredDataClasses' is distinct from v_node.bound_node->'requiredDataClasses'
     or (v_decision.decision_kind='search' and not exists (
       select 1 from jsonb_array_elements(
         case when jsonb_typeof(v_decision.decision_input->'classificationReceipts') = 'array'
           then v_decision.decision_input->'classificationReceipts' else '[]'::jsonb end
       ) receipt(value)
        where receipt.value->>'nodeId' = v_job.node_id
          and receipt.value#>>'{receipt,dataClassificationDigest}' = v_attempt.request_proof_body->>'dataClassificationDigest'
          and receipt.value#>'{receipt,requiredDataClasses}' = v_attempt.request_proof_body->'requiredDataClasses'
          and receipt.value#>>'{receipt,schemaVersion}' = '1'
          and receipt.value#>>'{receipt,taxonomyRevision}' = 'noitra-data-taxonomy-v1'
          and receipt.value#>>'{receipt,classifierRevision}' = 'noitra-provider-text-rules-v1'
          and private.is_canonical_data_class_set_v1(receipt.value#>'{receipt,requiredDataClasses}')
     ))
     or (v_decision.decision_kind='baseline' and (
       v_decision.mode<>'work' or v_decision.lane_kind<>'raw'
       or v_decision.plan_digest is not null
       or v_decision.baseline_contract_digest is distinct from v_decision.decision_input#>>'{baselineContract,digest}'
       or v_decision.baseline_contract_digest is distinct from v_binding.binding_body->>'baselineContractDigest'
       or v_decision.decision_input#>>'{baselineContract,workspaceId}' is distinct from p_workspace_id::text
       or v_decision.decision_input#>>'{baselineContract,runId}' is distinct from v_job.run_id::text
       or v_decision.decision_input#>>'{baselineContract,laneId}' is distinct from v_job.lane_id::text
       or v_decision.decision_input#>>'{baselineContract,stageGeneration}' is distinct from v_job.stage_generation::text
       or v_decision.decision_input#>'{baselineContract,boundNode}' is distinct from v_node.bound_node
       or v_decision.decision_input#>>'{baselineContract,classificationReceipt,dataClassificationDigest}' is distinct from v_attempt.request_proof_body->>'dataClassificationDigest'
       or v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}' is distinct from v_attempt.request_proof_body->'requiredDataClasses'
       or v_decision.decision_input#>>'{baselineContract,classificationReceipt,schemaVersion}' is distinct from '1'
       or v_decision.decision_input#>>'{baselineContract,classificationReceipt,taxonomyRevision}' is distinct from 'noitra-data-taxonomy-v1'
       or v_decision.decision_input#>>'{baselineContract,classificationReceipt,classifierRevision}' is distinct from 'noitra-provider-text-rules-v1'
       or not private.is_canonical_data_class_set_v1(v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}')
     ))
     or not private.is_canonical_data_class_set_v1(v_attempt.request_proof_body->'requiredDataClasses')
     or not private.is_canonical_data_class_set_v1(v_node.bound_node->'allowedDataClasses')
     or exists (select 1 from jsonb_array_elements_text(v_attempt.request_proof_body->'requiredDataClasses') c(value)
       where not (v_node.bound_node->'allowedDataClasses' ? c.value)) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  select count(*)::integer into v_allocation_count
    from public.route_bound_node_allocations a
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id;
  select count(*)::integer into v_ready_allocation_count
    from public.route_bound_node_allocations a
    join public.route_hold_allocations h on h.workspace_id = a.workspace_id
      and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
      and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
      and h.resource_unit = a.resource_unit
    join public.reservations r on r.workspace_id = h.workspace_id
      and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
      and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
      and r.resource_unit = h.resource_unit
   where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
     and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
     and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
     and r.state = 'held';
  if v_allocation_count < 1 or v_allocation_count <> v_ready_allocation_count then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  if exists (select 1 from public.route_bound_node_allocations a
      where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
        and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
        and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id)
     is not true then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  for v_allocation in
    select a.allocation_id, h.upper_units
      from public.route_bound_node_allocations a
      join public.route_hold_allocations h on h.workspace_id = a.workspace_id
        and h.allocation_id = a.allocation_id and h.route_binding_id = a.route_binding_id
        and h.run_id = a.allocation_run_id and h.lane_id = a.allocation_lane_id
        and h.resource_unit = a.resource_unit
      join public.reservations r on r.workspace_id = h.workspace_id
        and r.idempotency_key = h.reservation_key and r.run_id = h.run_id
        and r.lane_id = h.lane_id and r.budget_account_id = h.budget_account_id
        and r.resource_unit = h.resource_unit
     where a.workspace_id = p_workspace_id and a.route_binding_id = v_job.route_binding_id
       and a.run_id = v_job.run_id and a.lane_id = v_job.lane_id
       and a.stage_generation = v_job.stage_generation and a.node_id = v_job.node_id
       and r.state = 'held'
     order by h.allocation_id
  loop
    v_allocation_count := v_allocation_count + 1;
    perform private.move_route_allocation_units(
      p_workspace_id, v_allocation.allocation_id,
      'permit-consume:' || p_permit_id::text || ':' || v_allocation.allocation_id::text,
      'allocated_to_nodes', 'attempt_in_flight', v_allocation.upper_units,
      v_attempt.request_proof_digest
    );
  end loop;
  if v_allocation_count < 1 then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  update private.execution_send_permits set state = 'consumed', consumed_at = v_now
   where workspace_id = p_workspace_id and permit_id = p_permit_id and state = 'issued';
  if not found then return jsonb_build_object('schemaVersion',1,'outcome','denied'); end if;
  update private.execution_attempts set settlement_state = 'reserved', updated_at = v_now
   where workspace_id = p_workspace_id and attempt_id = p_attempt_id
     and dispatch_state = 'send_permitted' and settlement_state = 'unstarted';
  if not found then raise exception 'EXECUTION_ATTEMPT_STATE_CHANGED' using errcode = '40001'; end if;

  insert into private.execution_permit_events(workspace_id,permit_id,attempt_id,state)
  values (p_workspace_id,p_permit_id,p_attempt_id,'consumed');
  select coalesce(max(e.event_seq),0) + 1 into v_event_seq
    from private.execution_attempt_events e
   where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
  insert into private.execution_attempt_events(
    workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
  ) values (p_workspace_id,p_attempt_id,v_event_seq,'permit_consumed','send_permitted','none','reserved');

  return jsonb_build_object('schemaVersion',1,'outcome','consumed',
    'consumedAtUtc',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

reset role;
commit;


