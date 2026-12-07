-- N4-08 durable, dependency-aware route execution queue.
-- An expired worker lease moves to recovery_required; it never automatically
-- replays a provider request whose external effect may be unknown.

alter table public.jobs drop constraint jobs_gate_state_check;
alter table public.jobs add constraint jobs_gate_state_check
  check (gate_state in ('open','preflight','assessment','context','planning','routing','execution','blocked'));
alter table private.route_execution_outbox
  add constraint route_execution_outbox_execution_queue_pin_key
  unique (workspace_id,outbox_id,route_binding_id,run_id,lane_id,stage_generation);

create table private.execution_node_jobs (
  workspace_id uuid not null,
  execution_job_id uuid not null default gen_random_uuid(),
  route_outbox_id uuid not null,
  route_binding_id uuid not null,
  route_decision_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  node_ordinal smallint not null check (node_ordinal between 0 and 15),
  execution_kind text not null check (execution_kind in ('model','local')),
  depends_on text[] not null default '{}',
  state text not null default 'waiting' check (state in (
    'waiting','ready','leased','succeeded','failed','blocked','cancelled','recovery_required'
  )),
  ready_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  fence bigint not null default 0 check (fence >= 0),
  attempts smallint not null default 0 check (attempts between 0 and 5),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  primary key (workspace_id, execution_job_id),
  unique (workspace_id, route_binding_id, node_id),
  unique (workspace_id, execution_job_id, route_binding_id, run_id, lane_id, stage_generation, node_id),
  foreign key (workspace_id, route_outbox_id, route_binding_id, run_id, lane_id, stage_generation)
    references private.route_execution_outbox(workspace_id, outbox_id, route_binding_id, run_id, lane_id, stage_generation)
    on delete restrict,
  foreign key (workspace_id, run_id, lane_id, stage_generation, route_decision_id)
    references public.route_decisions(workspace_id, run_id, lane_id, stage_generation, route_decision_id)
    on delete restrict,
  foreign key (workspace_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    references public.route_bound_nodes(workspace_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    on delete restrict,
  check (cardinality(depends_on) <= 15 and array_position(depends_on, null) is null),
  check (not (node_id = any(depends_on))),
  check ((state = 'leased' and lease_owner is not null and lease_until is not null and finished_at is null)
    or (state in ('waiting','ready') and lease_owner is null and lease_until is null and finished_at is null)
    or (state in ('succeeded','failed','blocked','cancelled','recovery_required')
      and lease_owner is null and lease_until is null and finished_at is not null))
);
create index execution_node_jobs_ready
  on private.execution_node_jobs(ready_at, created_at, workspace_id, execution_job_id) where state = 'ready';
create index execution_node_jobs_expired
  on private.execution_node_jobs(lease_until, workspace_id, execution_job_id) where state = 'leased';
create index execution_node_jobs_binding
  on private.execution_node_jobs(workspace_id, route_binding_id, node_ordinal, node_id);

create table private.execution_node_job_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  execution_job_id uuid not null,
  route_binding_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null,
  node_id text not null,
  event_type text not null check (event_type in (
    'queued','ready','claimed','lease_renewed','succeeded','failed','blocked','cancelled','recovery_required'
  )),
  lease_fence bigint not null check (lease_fence >= 0),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, event_id),
  foreign key (workspace_id, execution_job_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    references private.execution_node_jobs(workspace_id, execution_job_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    on delete restrict
);
create index execution_node_job_events_history
  on private.execution_node_job_events(workspace_id, execution_job_id, created_at, event_id);

create trigger execution_node_job_events_append_only before update or delete
  on private.execution_node_job_events for each row execute function private.reject_append_only_change();

create function private.queue_execution_nodes_from_route_outbox()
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
     and d.status in ('selected','selected_approximate') and d.decision_kind = 'search';
  if not found or jsonb_typeof(v_decision.decision_input #> '{plan,body,nodes}') is distinct from 'array' then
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
create trigger queue_execution_nodes_from_route_outbox
  after insert on private.route_execution_outbox for each row
  execute function private.queue_execution_nodes_from_route_outbox();

create function private.cancel_execution_node_jobs_for_parent_gate()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_reason text;
begin
  if (new.state not in ('failed','cancelled') and new.gate_state <> 'blocked')
     or (new.state is not distinct from old.state and new.gate_state is not distinct from old.gate_state) then
    return new;
  end if;
  v_reason := case when new.state = 'cancelled' then 'RUN_CANCELLED'
    when new.state = 'failed' then 'RUN_FAILED' else 'EXECUTION_GATE_BLOCKED' end;
  with transitioned as (
    update private.execution_node_jobs j set
      state = case when j.state = 'leased' then 'recovery_required' else 'cancelled' end,
      lease_owner = null, lease_until = null,
      fence = case when j.fence < 9223372036854775807 then j.fence + 1 else j.fence end,
      reason_code = v_reason, finished_at = clock_timestamp()
     where j.workspace_id = new.workspace_id and j.run_id = new.run_id and j.lane_id = new.lane_id
       and j.state in ('waiting','ready','leased')
    returning j.workspace_id,j.execution_job_id,j.route_binding_id,j.run_id,j.lane_id,
      j.stage_generation,j.node_id,j.state,j.fence,j.reason_code
  )
  insert into private.execution_node_job_events(
    workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,
    node_id,event_type,lease_fence,reason_code
  )
  select workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,
    node_id,case when state = 'recovery_required' then 'recovery_required' else 'cancelled' end,
    fence,reason_code from transitioned;
  return new;
end
$$;
create trigger cancel_execution_node_jobs_for_parent_gate
  after update of state,gate_state on public.jobs for each row
  execute function private.cancel_execution_node_jobs_for_parent_gate();

create function private.validate_execution_attempt_node_lease()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from private.execution_node_jobs j
     where j.workspace_id = new.workspace_id and j.route_binding_id = new.route_binding_id
       and j.run_id = new.run_id and j.lane_id = new.lane_id
       and j.stage_generation = new.stage_generation and j.node_id = new.node_id
       and j.execution_kind = 'model' and j.state = 'leased'
       and j.lease_owner = new.worker_id and j.fence = new.lease_fence
       and j.lease_until > clock_timestamp()
  ) then raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001'; end if;
  return new;
end
$$;
grant execute on function private.validate_execution_attempt_node_lease() to noitra_rpc_owner;
set local role noitra_rpc_owner;
create trigger execution_attempt_node_lease_guard before insert on private.execution_attempts
  for each row execute function private.validate_execution_attempt_node_lease();
reset role;

create function private.claim_execution_node_job(p_worker uuid, p_lease_seconds integer)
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
   where j.state = 'ready' and j.attempts < 5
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

create function private.read_execution_node_job(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype; v_run public.runs%rowtype;
  v_binding public.route_bindings%rowtype; v_decision public.route_decisions%rowtype;
  v_plan_node jsonb; v_bound_node jsonb;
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

create function private.renew_execution_node_job(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint, p_lease_seconds integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype;
begin
  if p_lease_seconds not between 10 and 300 then raise exception 'INVALID_LEASE' using errcode = 'P0001'; end if;
  update private.execution_node_jobs j set lease_until = least(clock_timestamp() + make_interval(secs => p_lease_seconds),
      (select n.deadline_at from public.route_bound_nodes n where n.workspace_id = j.workspace_id
        and n.route_binding_id = j.route_binding_id and n.run_id = j.run_id and n.lane_id = j.lane_id
        and n.stage_generation = j.stage_generation and n.node_id = j.node_id))
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
     and j.state = 'leased' and j.lease_owner = p_worker and j.fence = p_fence
     and j.lease_until > clock_timestamp()
     and exists (select 1 from public.runs r join public.run_lanes l
       on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = j.workspace_id and r.id = j.run_id and r.status in ('queued','running')
         and l.id = j.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     and not exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = j.workspace_id and x.route_binding_id = j.route_binding_id
         and x.run_id = j.run_id and x.lane_id = j.lane_id and x.stage_generation = j.stage_generation)
   returning * into v_job;
  if not found or v_job.lease_until <= clock_timestamp() then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence)
  values(v_job.workspace_id,v_job.execution_job_id,v_job.route_binding_id,v_job.run_id,
    v_job.lane_id,v_job.stage_generation,v_job.node_id,'lease_renewed',v_job.fence);
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,
    'leaseFence',v_job.fence::text,'leaseUntilUtc',to_char(v_job.lease_until at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

create function private.recover_expired_execution_node_job(p_batch_size integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_batch_size not between 1 and 100 then raise exception 'INVALID_BATCH_SIZE' using errcode = 'P0001'; end if;
  with expired as (
    select j.workspace_id,j.execution_job_id,j.route_binding_id,j.run_id,j.lane_id,
      j.stage_generation,j.node_id,j.fence
      from private.execution_node_jobs j where j.state = 'leased' and j.lease_until <= clock_timestamp()
      order by j.lease_until,j.created_at,j.execution_job_id limit p_batch_size for update skip locked
  ), updated as (
    update private.execution_node_jobs j set state = 'recovery_required',lease_owner = null,
      lease_until = null,reason_code = 'WORKER_LEASE_EXPIRED',finished_at = clock_timestamp()
      from expired e where j.workspace_id = e.workspace_id and j.execution_job_id = e.execution_job_id
      returning j.workspace_id,j.execution_job_id,j.route_binding_id,j.run_id,j.lane_id,j.stage_generation,j.node_id,j.fence
  )
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
  select workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,node_id,
    'recovery_required',fence,'WORKER_LEASE_EXPIRED' from updated;
  get diagnostics v_count = row_count;
  return v_count;
end
$$;

create function private.complete_execution_node_job(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype; v_updated integer;
begin
  select * into v_job from private.execution_node_jobs j where j.workspace_id = p_workspace_id
    and j.execution_job_id = p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.runs r join public.run_lanes l
      on l.workspace_id = r.workspace_id and l.run_id = r.id
      join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
      join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
      join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
     where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
       and l.id = v_job.lane_id and l.status in ('queued','running')
       and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  if v_job.execution_kind = 'model' and not exists (
    select 1 from private.execution_attempts a where a.workspace_id = p_workspace_id
      and a.route_binding_id = v_job.route_binding_id and a.run_id = v_job.run_id
      and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
      and a.node_id = v_job.node_id and a.dispatch_state = 'finished'
      and a.content_state = 'candidate_ready' and a.candidate_manifest is not null
      and a.worker_id = p_worker and a.lease_fence = p_fence
      and a.attempt_ordinal = (select max(latest.attempt_ordinal) from private.execution_attempts latest
        where latest.workspace_id = a.workspace_id and latest.route_binding_id = a.route_binding_id
          and latest.run_id = a.run_id and latest.lane_id = a.lane_id
          and latest.stage_generation = a.stage_generation and latest.node_id = a.node_id)
  ) then raise exception 'EXECUTION_CANDIDATE_NOT_READY' using errcode = '23514'; end if;
  if v_job.execution_kind = 'local' then
    raise exception 'LOCAL_NODE_RESULT_AUTHORITY_UNAVAILABLE' using errcode = '55000';
  end if;
  update private.execution_node_jobs j set state = 'succeeded',lease_owner = null,
    lease_until = null,finished_at = clock_timestamp()
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
     and j.state = 'leased' and j.lease_owner = p_worker and j.fence = p_fence;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence)
  values(v_job.workspace_id,v_job.execution_job_id,v_job.route_binding_id,v_job.run_id,
    v_job.lane_id,v_job.stage_generation,v_job.node_id,'succeeded',v_job.fence);
  with ready_nodes as (
    update private.execution_node_jobs next_node set state = 'ready',ready_at = clock_timestamp()
   where next_node.workspace_id = p_workspace_id and next_node.route_binding_id = v_job.route_binding_id
     and next_node.state = 'waiting'
     and v_job.node_id = any(next_node.depends_on)
     and not exists (
       select 1 from unnest(next_node.depends_on) dep(node_id)
       where not exists (select 1 from private.execution_node_jobs parent
         where parent.workspace_id = next_node.workspace_id and parent.route_binding_id = next_node.route_binding_id
           and parent.node_id = dep.node_id and parent.state = 'succeeded')
     ) returning next_node.workspace_id,next_node.execution_job_id,next_node.route_binding_id,
       next_node.run_id,next_node.lane_id,next_node.stage_generation,next_node.node_id,next_node.fence
  )
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence)
  select workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,node_id,'ready',fence
    from ready_nodes;
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,'state','succeeded');
end
$$;

alter table private.execution_node_jobs enable row level security;
alter table private.execution_node_job_events enable row level security;
revoke all on private.execution_node_jobs,private.execution_node_job_events
  from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert,update on private.execution_node_jobs to noitra_rpc_owner;
grant select,insert on private.execution_node_job_events to noitra_rpc_owner;
grant select on public.runs,public.run_lanes,public.workspaces,public.memberships,public.jobs,
  public.route_bindings,public.route_bound_nodes,public.route_decisions,
  public.route_binding_invalidation_events,private.route_execution_outbox to noitra_rpc_owner;
grant update on public.jobs to noitra_rpc_owner;
grant select on private.execution_attempts to noitra_rpc_owner;
grant select on private.execution_node_jobs to noitra_rpc_owner;
revoke all on function private.queue_execution_nodes_from_route_outbox()
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.cancel_execution_node_jobs_for_parent_gate()
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.validate_execution_attempt_node_lease()
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.claim_execution_node_job(uuid,integer)
  from public,anon,authenticated,noitra_web;
revoke all on function private.read_execution_node_job(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web;
revoke all on function private.renew_execution_node_job(uuid,uuid,uuid,bigint,integer)
  from public,anon,authenticated,noitra_web;
revoke all on function private.recover_expired_execution_node_job(integer)
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.complete_execution_node_job(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web;
grant execute on function private.claim_execution_node_job(uuid,integer) to noitra_worker;
grant execute on function private.read_execution_node_job(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.renew_execution_node_job(uuid,uuid,uuid,bigint,integer) to noitra_worker;
grant execute on function private.complete_execution_node_job(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.recover_expired_execution_node_job(integer) to noitra_worker;
alter function private.queue_execution_nodes_from_route_outbox() owner to noitra_rpc_owner;
alter function private.cancel_execution_node_jobs_for_parent_gate() owner to noitra_rpc_owner;
alter function private.validate_execution_attempt_node_lease() owner to noitra_rpc_owner;
alter function private.claim_execution_node_job(uuid,integer) owner to noitra_rpc_owner;
alter function private.read_execution_node_job(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.renew_execution_node_job(uuid,uuid,uuid,bigint,integer) owner to noitra_rpc_owner;
alter function private.recover_expired_execution_node_job(integer) owner to noitra_rpc_owner;
alter function private.complete_execution_node_job(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
