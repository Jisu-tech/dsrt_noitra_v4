-- Keep unsupported local plan nodes queued until the local execution path,
-- source-backed economics, and terminal lifecycle are all production-ready.
begin;

set local role noitra_rpc_owner;

create or replace function private.claim_execution_node_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job
    from private.execution_node_jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
    join public.run_lanes l on l.workspace_id = j.workspace_id and l.run_id = j.run_id and l.id = j.lane_id
    join public.jobs q on q.workspace_id = j.workspace_id and q.run_id = j.run_id and q.lane_id = j.lane_id
    join public.workspaces w on w.id = j.workspace_id and w.state = 'active'
    join public.memberships m on m.workspace_id = j.workspace_id and m.user_id = r.user_id and m.state = 'active'
    join public.route_bindings b on b.workspace_id = j.workspace_id and b.route_binding_id = j.route_binding_id
      and b.run_id = j.run_id and b.lane_id = j.lane_id and b.stage_generation = j.stage_generation
    join public.route_decisions d on d.workspace_id = j.workspace_id and d.route_decision_id = j.route_decision_id
      and d.run_id = j.run_id and d.lane_id = j.lane_id and d.stage_generation = j.stage_generation
   where j.execution_kind = 'model' and j.state = 'ready' and j.attempts < 5
     and r.status in ('queued','running') and l.status in ('queued','running')
     and q.state = 'ready' and q.gate_state = 'execution'
     and not exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = j.workspace_id and x.route_binding_id = j.route_binding_id
         and x.run_id = j.run_id and x.lane_id = j.lane_id and x.stage_generation = j.stage_generation)
     and not exists (
       select 1 from unnest(j.depends_on) dep(node_id)
       where not exists (select 1 from private.execution_node_jobs prior
         where prior.workspace_id = j.workspace_id and prior.route_binding_id = j.route_binding_id
           and prior.run_id = j.run_id and prior.lane_id = j.lane_id
           and prior.stage_generation = j.stage_generation and prior.node_id = dep.node_id
           and prior.state = 'succeeded')
     )
   order by j.ready_at, j.node_ordinal, j.created_at, j.execution_job_id
   limit 1 for update of j, r, l, q skip locked;
  if not found then return null; end if;

  update private.execution_node_jobs j set state = 'leased', lease_owner = p_worker,
    lease_until = least(clock_timestamp() + make_interval(secs => p_lease_seconds),
      (select n.deadline_at from public.route_bound_nodes n
        where n.workspace_id = v_job.workspace_id and n.route_binding_id = v_job.route_binding_id
          and n.run_id = v_job.run_id and n.lane_id = v_job.lane_id
          and n.stage_generation = v_job.stage_generation and n.node_id = v_job.node_id)),
    fence = j.fence + 1, attempts = j.attempts + 1
   where j.workspace_id = v_job.workspace_id and j.execution_job_id = v_job.execution_job_id
   returning * into v_job;
  if v_job.lease_until <= clock_timestamp() then
    update private.execution_node_jobs set state = 'recovery_required', lease_owner = null,
      lease_until = null, reason_code = 'NODE_DEADLINE_EXPIRED', finished_at = clock_timestamp()
     where workspace_id = v_job.workspace_id and execution_job_id = v_job.execution_job_id;
    insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
      run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
    values(v_job.workspace_id,v_job.execution_job_id,v_job.route_binding_id,v_job.run_id,
      v_job.lane_id,v_job.stage_generation,v_job.node_id,'recovery_required',v_job.fence,'NODE_DEADLINE_EXPIRED');
    return null;
  end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence)
  values(v_job.workspace_id,v_job.execution_job_id,v_job.route_binding_id,v_job.run_id,
    v_job.lane_id,v_job.stage_generation,v_job.node_id,'claimed',v_job.fence);
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,
    'workspaceId',v_job.workspace_id,'routeOutboxId',v_job.route_outbox_id,
    'routeBindingId',v_job.route_binding_id,'routeDecisionId',v_job.route_decision_id,
    'runId',v_job.run_id,'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,
    'nodeId',v_job.node_id,'nodeOrdinal',v_job.node_ordinal,'executionKind',v_job.execution_kind,
    'dependsOn',to_jsonb(v_job.depends_on),
    'leaseFence',v_job.fence::text,'leaseUntilUtc',to_char(v_job.lease_until at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'attempt',v_job.attempts);
end
$$;

commit;
