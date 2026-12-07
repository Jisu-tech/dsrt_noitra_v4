-- Queue route selection for dependent model nodes only after their complete,
-- plan-bound predecessor artifacts exist. Model execution claims remain gated
-- until a later V2 migration persists an exact node-route authorization.
begin;

grant select, references on private.execution_node_jobs to noitra_rpc_owner;
grant select, references on public.runs to noitra_rpc_owner;
grant select on private.execution_node_artifacts, public.runs, public.run_lanes,
  public.jobs, public.workspaces, public.memberships, public.route_bindings,
  public.route_decisions, public.route_bound_nodes, public.route_binding_invalidation_events
  to noitra_rpc_owner;
grant update on private.execution_node_jobs to noitra_rpc_owner;
grant execute on function private.reject_append_only_change() to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.execution_node_route_jobs (
  workspace_id uuid not null,
  route_job_id uuid not null default gen_random_uuid(),
  plan_execution_id uuid not null,
  execution_job_id uuid not null,
  route_binding_id uuid not null,
  route_decision_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  node_ordinal smallint not null check (node_ordinal between 0 and 15),
  depends_on text[] not null check (cardinality(depends_on) between 1 and 15
    and array_position(depends_on,null) is null),
  state text not null default 'waiting' check (state in (
    'waiting','ready','leased','authorized','blocked','cancelled','recovery_required'
  )),
  authorization_digest text check (authorization_digest is null or authorization_digest ~ '^[0-9a-f]{64}$'),
  ready_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  fence bigint not null default 0 check (fence between 0 and 9223372036854775807),
  attempts smallint not null default 0 check (attempts between 0 and 5),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  primary key (workspace_id,route_job_id),
  unique (workspace_id,execution_job_id),
  foreign key (workspace_id,plan_execution_id,run_id,lane_id)
    references private.execution_plan_instances(workspace_id,plan_execution_id,run_id,lane_id)
    on delete restrict,
  foreign key (workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,node_id)
    references private.execution_node_jobs(workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,node_id)
    on delete restrict,
  check ((state='leased' and lease_owner is not null and lease_until is not null and finished_at is null)
    or (state in ('waiting','ready') and lease_owner is null and lease_until is null and finished_at is null)
    or (state in ('authorized','blocked','cancelled','recovery_required')
      and lease_owner is null and lease_until is null and finished_at is not null)),
  check ((state='authorized')=(authorization_digest is not null))
);
create index execution_node_route_jobs_ready
  on private.execution_node_route_jobs(ready_at,created_at,route_job_id) where state='ready';
create index execution_node_route_jobs_expired
  on private.execution_node_route_jobs(lease_until,created_at,route_job_id) where state='leased';
create index execution_node_route_jobs_plan
  on private.execution_node_route_jobs(workspace_id,plan_execution_id,node_ordinal,node_id);

create table private.execution_node_route_job_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  route_job_id uuid not null,
  run_id uuid not null,
  event_type text not null check (event_type in (
    'queued','ready','claimed','lease_renewed','retry_scheduled','authorized','blocked','cancelled','recovery_required'
  )),
  lease_fence bigint not null check (lease_fence between 0 and 9223372036854775807),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,event_id),
  foreign key (workspace_id,route_job_id)
    references private.execution_node_route_jobs(workspace_id,route_job_id) on delete restrict,
  foreign key (workspace_id,run_id) references public.runs(workspace_id,id) on delete restrict
);
create index execution_node_route_job_events_history
  on private.execution_node_route_job_events(workspace_id,route_job_id,created_at,event_id);
create trigger execution_node_route_job_events_append_only
  before update or delete on private.execution_node_route_job_events
  for each row execute function private.reject_append_only_change();
alter table private.execution_node_route_jobs enable row level security;
alter table private.execution_node_route_job_events enable row level security;
revoke all on private.execution_node_route_jobs,private.execution_node_route_job_events
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert,update on private.execution_node_route_jobs to noitra_rpc_owner;
grant select,insert on private.execution_node_route_job_events to noitra_rpc_owner;

create function private.execution_node_route_predecessors_ready_v1(
  p_workspace_id uuid,p_plan_execution_id uuid,p_run_id uuid,p_lane_id uuid,
  p_stage_generation bigint,p_depends_on text[]
)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(cardinality(p_depends_on)>0 and not exists(
    select 1 from unnest(p_depends_on) dep(node_id)
    where not exists(
      select 1 from private.execution_node_jobs parent
      join private.execution_node_artifacts artifact on artifact.workspace_id=parent.workspace_id
        and artifact.execution_job_id=parent.execution_job_id
        and artifact.plan_execution_id=p_plan_execution_id
        and artifact.route_binding_id=parent.route_binding_id and artifact.run_id=parent.run_id
        and artifact.lane_id=parent.lane_id and artifact.stage_generation=parent.stage_generation
        and artifact.node_id=parent.node_id
      where parent.workspace_id=p_workspace_id and parent.plan_execution_id=p_plan_execution_id
        and parent.run_id=p_run_id and parent.lane_id=p_lane_id
        and parent.node_id=dep.node_id
        and parent.state='succeeded'
    )
  ),false)
$$;
alter function private.execution_node_route_predecessors_ready_v1(uuid,uuid,uuid,uuid,bigint,text[])
  owner to noitra_rpc_owner;
revoke all on function private.execution_node_route_predecessors_ready_v1(uuid,uuid,uuid,uuid,bigint,text[])
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;

create function private.materialize_execution_node_route_jobs_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  insert into private.execution_node_route_jobs(
    workspace_id,plan_execution_id,execution_job_id,route_binding_id,route_decision_id,
    run_id,lane_id,stage_generation,node_id,node_ordinal,depends_on,state
  )
  select j.workspace_id,j.plan_execution_id,j.execution_job_id,j.route_binding_id,j.route_decision_id,
    j.run_id,j.lane_id,j.stage_generation,j.node_id,j.node_ordinal,j.depends_on,
    case when j.state='ready' and private.execution_node_route_predecessors_ready_v1(
      j.workspace_id,j.plan_execution_id,j.run_id,j.lane_id,j.stage_generation,j.depends_on
    ) then 'ready' else 'waiting' end
    from private.execution_node_jobs j
   where j.workspace_id=new.workspace_id and j.route_binding_id=new.route_binding_id
     and j.run_id=new.run_id and j.lane_id=new.lane_id and j.stage_generation=new.stage_generation
     and j.plan_execution_id is not null and j.execution_kind='model'
     and cardinality(j.depends_on)>0
   order by j.node_ordinal;
  get diagnostics v_count=row_count;
  if v_count<0 or v_count>15 then
    raise exception 'EXECUTION_NODE_ROUTE_JOB_SET_INVALID' using errcode='23514';
  end if;
  insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence)
  select r.workspace_id,r.route_job_id,r.run_id,
    case when r.state='ready' then 'ready' else 'queued' end,r.fence
    from private.execution_node_route_jobs r where r.workspace_id=new.workspace_id
      and r.route_binding_id=new.route_binding_id and r.run_id=new.run_id
      and r.lane_id=new.lane_id and r.stage_generation=new.stage_generation;
  return new;
end
$$;
alter function private.materialize_execution_node_route_jobs_v1() owner to noitra_rpc_owner;
revoke all on function private.materialize_execution_node_route_jobs_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.materialize_execution_node_route_jobs_v1() to noitra_rpc_owner,postgres;

create function private.activate_execution_node_route_job_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_route_job private.execution_node_route_jobs%rowtype;
begin
  if new.state is not distinct from old.state or new.plan_execution_id is null
     or new.state not in ('ready','succeeded') then return new; end if;
  for v_route_job in
    select r.* from private.execution_node_route_jobs r
     where r.workspace_id=new.workspace_id and r.plan_execution_id=new.plan_execution_id
       and r.state='waiting'
       and ((new.state='ready' and r.execution_job_id=new.execution_job_id)
         or (new.state='succeeded' and new.node_id=any(r.depends_on)))
     order by r.node_ordinal,r.route_job_id
     for update
  loop
    if private.execution_node_route_predecessors_ready_v1(
      v_route_job.workspace_id,v_route_job.plan_execution_id,v_route_job.run_id,
      v_route_job.lane_id,v_route_job.stage_generation,v_route_job.depends_on
    ) then
      update private.execution_node_route_jobs set state='ready',ready_at=clock_timestamp(),reason_code=null
       where workspace_id=v_route_job.workspace_id and route_job_id=v_route_job.route_job_id and state='waiting';
      if found then
        insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence)
        values(v_route_job.workspace_id,v_route_job.route_job_id,v_route_job.run_id,'ready',v_route_job.fence);
      end if;
    end if;
  end loop;
  return new;
end
$$;
alter function private.activate_execution_node_route_job_v1() owner to noitra_rpc_owner;
revoke all on function private.activate_execution_node_route_job_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.activate_execution_node_route_job_v1() to noitra_rpc_owner;
grant execute on function private.activate_execution_node_route_job_v1() to postgres;

create function private.claim_execution_node_route_job_v1(p_worker uuid,p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_route_jobs%rowtype; v_deadline timestamptz;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode='P0001';
  end if;
  select r.* into v_job
    from private.execution_node_route_jobs r
    join private.execution_node_jobs j on j.workspace_id=r.workspace_id
      and j.execution_job_id=r.execution_job_id and j.plan_execution_id=r.plan_execution_id
    join public.runs run on run.workspace_id=r.workspace_id and run.id=r.run_id
    join public.run_lanes lane on lane.workspace_id=r.workspace_id and lane.run_id=r.run_id and lane.id=r.lane_id
    join public.jobs q on q.workspace_id=r.workspace_id and q.run_id=r.run_id and q.lane_id=r.lane_id
    join public.workspaces w on w.id=r.workspace_id and w.state='active'
    join public.memberships m on m.workspace_id=r.workspace_id and m.user_id=run.user_id and m.state='active'
    join public.route_bound_nodes n on n.workspace_id=r.workspace_id and n.route_binding_id=r.route_binding_id
      and n.run_id=r.run_id and n.lane_id=r.lane_id and n.stage_generation=r.stage_generation and n.node_id=r.node_id
   where (r.state='ready' or (r.state='leased' and r.lease_until<=clock_timestamp()))
     and r.attempts<5 and j.state='ready' and j.execution_kind='model'
     and run.status in ('queued','running') and lane.status in ('queued','running')
     and q.state='ready' and q.gate_state='execution'
     and not exists(select 1 from public.route_binding_invalidation_events x
       where x.workspace_id=r.workspace_id and x.route_binding_id=r.route_binding_id
         and x.run_id=r.run_id and x.lane_id=r.lane_id and x.stage_generation=r.stage_generation)
     and private.execution_node_route_predecessors_ready_v1(
       r.workspace_id,r.plan_execution_id,r.run_id,r.lane_id,r.stage_generation,r.depends_on)
   order by r.ready_at,r.node_ordinal,r.created_at,r.route_job_id
   limit 1 for update of r,j,run,lane,q skip locked;
  if not found then return null; end if;
  select n.deadline_at into v_deadline from public.route_bound_nodes n
   where n.workspace_id=v_job.workspace_id and n.route_binding_id=v_job.route_binding_id
     and n.run_id=v_job.run_id and n.lane_id=v_job.lane_id
     and n.stage_generation=v_job.stage_generation and n.node_id=v_job.node_id;
  update private.execution_node_route_jobs r set state='leased',lease_owner=p_worker,
    lease_until=least(clock_timestamp()+make_interval(secs=>p_lease_seconds),v_deadline),
    fence=r.fence+1,attempts=r.attempts+1,finished_at=null
   where r.workspace_id=v_job.workspace_id and r.route_job_id=v_job.route_job_id
   returning * into v_job;
  if v_job.lease_until<=clock_timestamp() then
    update private.execution_node_route_jobs set state='recovery_required',lease_owner=null,
      lease_until=null,reason_code='NODE_ROUTE_DEADLINE_EXPIRED',finished_at=clock_timestamp()
     where workspace_id=v_job.workspace_id and route_job_id=v_job.route_job_id;
    insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence,reason_code)
    values(v_job.workspace_id,v_job.route_job_id,v_job.run_id,'recovery_required',v_job.fence,'NODE_ROUTE_DEADLINE_EXPIRED');
    return null;
  end if;
  insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence)
  values(v_job.workspace_id,v_job.route_job_id,v_job.run_id,'claimed',v_job.fence);
  return jsonb_build_object('schemaVersion',1,'routeJobId',v_job.route_job_id,
    'planExecutionId',v_job.plan_execution_id,'executionJobId',v_job.execution_job_id,
    'routeBindingId',v_job.route_binding_id,'routeDecisionId',v_job.route_decision_id,
    'workspaceId',v_job.workspace_id,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'stageGeneration',v_job.stage_generation,'nodeId',v_job.node_id,
    'nodeOrdinal',v_job.node_ordinal,'dependsOn',to_jsonb(v_job.depends_on),
    'leaseFence',v_job.fence::text,'leaseUntilUtc',to_char(v_job.lease_until at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'attempt',v_job.attempts);
end
$$;

create function private.read_execution_node_route_job_v1(
  p_worker uuid,p_workspace_id uuid,p_route_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_route_jobs%rowtype; v_decision public.route_decisions%rowtype;
  v_plan jsonb; v_predecessors jsonb; v_expected integer;
begin
  select * into v_job from private.execution_node_route_jobs r
   where r.workspace_id=p_workspace_id and r.route_job_id=p_route_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>p_worker
     or v_job.fence<>p_fence or v_job.lease_until<=clock_timestamp() then
    raise exception 'EXECUTION_NODE_ROUTE_LEASE_LOST' using errcode='P0001';
  end if;
  if not exists(select 1 from private.execution_node_jobs j
      join public.runs run on run.workspace_id=j.workspace_id and run.id=j.run_id
      join public.run_lanes lane on lane.workspace_id=j.workspace_id and lane.run_id=j.run_id and lane.id=j.lane_id
      join public.jobs q on q.workspace_id=j.workspace_id and q.run_id=j.run_id and q.lane_id=j.lane_id
      join public.workspaces w on w.id=j.workspace_id and w.state='active'
      join public.memberships m on m.workspace_id=j.workspace_id and m.user_id=run.user_id and m.state='active'
      where j.workspace_id=v_job.workspace_id and j.execution_job_id=v_job.execution_job_id
        and j.plan_execution_id=v_job.plan_execution_id and j.state='ready'
        and run.status in ('queued','running') and lane.status in ('queued','running')
        and q.state='ready' and q.gate_state='execution')
     or exists(select 1 from public.route_binding_invalidation_events x
       where x.workspace_id=v_job.workspace_id and x.route_binding_id=v_job.route_binding_id
         and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id and x.stage_generation=v_job.stage_generation)
     or not private.execution_node_route_predecessors_ready_v1(
       v_job.workspace_id,v_job.plan_execution_id,v_job.run_id,v_job.lane_id,v_job.stage_generation,v_job.depends_on) then
    raise exception 'EXECUTION_NODE_ROUTE_AUTHORITY_REVOKED' using errcode='P0001';
  end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id=v_job.workspace_id and d.route_decision_id=v_job.route_decision_id
     and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id and d.stage_generation=v_job.stage_generation
     and d.status in ('selected','selected_approximate') and d.decision_kind='search';
  if not found then raise exception 'EXECUTION_NODE_ROUTE_PLAN_UNAVAILABLE' using errcode='P0001'; end if;
  v_plan:=v_decision.decision_input->'plan';
  if v_plan->>'digest' is distinct from (select i.plan_digest from private.execution_plan_instances i
      where i.workspace_id=v_job.workspace_id and i.plan_execution_id=v_job.plan_execution_id)
     or not exists(select 1 from jsonb_array_elements(v_plan->'body'->'nodes') node(value)
       where node.value->>'id'=v_job.node_id and node.value->>'kind'='generate') then
    raise exception 'EXECUTION_NODE_ROUTE_PLAN_MISMATCH' using errcode='23514';
  end if;
  select count(*)::integer,coalesce(jsonb_agg(a.artifact_manifest order by a.node_id collate "C"),'[]'::jsonb)
    into v_expected,v_predecessors
    from unnest(v_job.depends_on) dep(node_id)
    join private.execution_node_jobs parent on parent.workspace_id=v_job.workspace_id
      and parent.plan_execution_id=v_job.plan_execution_id and parent.run_id=v_job.run_id
      and parent.lane_id=v_job.lane_id
      and parent.node_id=dep.node_id and parent.state='succeeded'
    join private.execution_node_artifacts a on a.workspace_id=parent.workspace_id
      and a.execution_job_id=parent.execution_job_id and a.plan_execution_id=v_job.plan_execution_id
      and a.route_binding_id=parent.route_binding_id and a.run_id=parent.run_id
      and a.lane_id=parent.lane_id and a.stage_generation=parent.stage_generation and a.node_id=parent.node_id;
  if v_expected<>cardinality(v_job.depends_on) then
    raise exception 'EXECUTION_NODE_ROUTE_PREDECESSOR_ARTIFACTS_UNAVAILABLE' using errcode='23514';
  end if;
  return jsonb_build_object('schemaVersion',1,'routeJobId',v_job.route_job_id,
    'planExecutionId',v_job.plan_execution_id,'executionJobId',v_job.execution_job_id,
    'workspaceId',v_job.workspace_id,'routeBindingId',v_job.route_binding_id,
    'routeDecisionId',v_job.route_decision_id,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'stageGeneration',v_job.stage_generation,'nodeId',v_job.node_id,'plan',v_plan,
    'dependsOn',to_jsonb(v_job.depends_on),'predecessorArtifacts',v_predecessors,
    'leaseFence',v_job.fence::text);
end
$$;

create function private.renew_execution_node_route_job_v1(
  p_worker uuid,p_workspace_id uuid,p_route_job_id uuid,p_fence bigint,p_lease_seconds integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_route_jobs%rowtype; v_deadline timestamptz;
begin
  if p_lease_seconds not between 10 and 300 then raise exception 'INVALID_LEASE' using errcode='P0001'; end if;
  select * into v_job from private.execution_node_route_jobs r
   where r.workspace_id=p_workspace_id and r.route_job_id=p_route_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>p_worker
     or v_job.fence<>p_fence or v_job.lease_until<=clock_timestamp() then
    raise exception 'EXECUTION_NODE_ROUTE_LEASE_LOST' using errcode='P0001';
  end if;
  select n.deadline_at into v_deadline from public.route_bound_nodes n
   where n.workspace_id=v_job.workspace_id and n.route_binding_id=v_job.route_binding_id
     and n.run_id=v_job.run_id and n.lane_id=v_job.lane_id
     and n.stage_generation=v_job.stage_generation and n.node_id=v_job.node_id;
  update private.execution_node_route_jobs set lease_until=least(
    clock_timestamp()+make_interval(secs=>p_lease_seconds),v_deadline)
   where workspace_id=v_job.workspace_id and route_job_id=v_job.route_job_id returning * into v_job;
  if v_job.lease_until<=clock_timestamp() then raise exception 'EXECUTION_NODE_ROUTE_DEADLINE_EXPIRED' using errcode='P0001'; end if;
  insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence)
  values(v_job.workspace_id,v_job.route_job_id,v_job.run_id,'lease_renewed',v_job.fence);
  return jsonb_build_object('schemaVersion',1,'routeJobId',v_job.route_job_id,
    'leaseFence',v_job.fence::text,
    'leaseUntilUtc',to_char(v_job.lease_until at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
end
$$;

create function private.recover_expired_execution_node_route_jobs_v1(p_batch_size integer)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_batch_size not between 1 and 100 then raise exception 'INVALID_BATCH_SIZE' using errcode='P0001'; end if;
  with expired as (
    select r.workspace_id,r.route_job_id,r.run_id,r.fence,r.attempts,j.state as node_state
      from private.execution_node_route_jobs r
      join private.execution_node_jobs j on j.workspace_id=r.workspace_id and j.execution_job_id=r.execution_job_id
     where r.state='leased' and r.lease_until<=clock_timestamp()
     order by r.lease_until,r.created_at,r.route_job_id limit p_batch_size for update of r skip locked
  ), changed as (
    update private.execution_node_route_jobs r set
      state=case when e.node_state='ready' and e.attempts<5 then 'ready' else 'recovery_required' end,
      lease_owner=null,lease_until=null,
      reason_code=case when e.node_state='ready' and e.attempts<5 then 'ROUTE_WORKER_LEASE_EXPIRED' else 'ROUTE_WORKER_RECOVERY_EXHAUSTED' end,
      finished_at=case when e.node_state='ready' and e.attempts<5 then null else clock_timestamp() end
      from expired e where r.workspace_id=e.workspace_id and r.route_job_id=e.route_job_id
      returning r.workspace_id,r.route_job_id,r.run_id,r.fence,r.state,r.reason_code
  )
  insert into private.execution_node_route_job_events(workspace_id,route_job_id,run_id,event_type,lease_fence,reason_code)
  select workspace_id,route_job_id,run_id,
    case when state='ready' then 'retry_scheduled' else 'recovery_required' end,fence,reason_code from changed;
  get diagnostics v_count=row_count;
  return v_count;
end
$$;

create or replace function private.claim_execution_node_job(p_worker uuid,p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then raise exception 'INVALID_LEASE' using errcode='P0001'; end if;
  select j.* into v_job from private.execution_node_jobs j
    join public.runs r on r.workspace_id=j.workspace_id and r.id=j.run_id
    join public.run_lanes l on l.workspace_id=j.workspace_id and l.run_id=j.run_id and l.id=j.lane_id
    join public.jobs q on q.workspace_id=j.workspace_id and q.run_id=j.run_id and q.lane_id=j.lane_id
    join public.workspaces w on w.id=j.workspace_id and w.state='active'
    join public.memberships m on m.workspace_id=j.workspace_id and m.user_id=r.user_id and m.state='active'
    join public.route_bindings b on b.workspace_id=j.workspace_id and b.route_binding_id=j.route_binding_id
      and b.run_id=j.run_id and b.lane_id=j.lane_id and b.stage_generation=j.stage_generation
    join public.route_decisions d on d.workspace_id=j.workspace_id and d.route_decision_id=j.route_decision_id
      and d.run_id=j.run_id and d.lane_id=j.lane_id and d.stage_generation=j.stage_generation
   where j.state='ready' and j.attempts<5 and r.status in ('queued','running')
     and l.status in ('queued','running') and q.state='ready' and q.gate_state='execution'
     and not exists(select 1 from public.route_binding_invalidation_events x
       where x.workspace_id=j.workspace_id and x.route_binding_id=j.route_binding_id
         and x.run_id=j.run_id and x.lane_id=j.lane_id and x.stage_generation=j.stage_generation)
     and (cardinality(j.depends_on)=0 or private.execution_node_route_predecessors_ready_v1(
       j.workspace_id,j.plan_execution_id,j.run_id,j.lane_id,j.stage_generation,j.depends_on))
     and (j.execution_kind<>'model' or cardinality(j.depends_on)=0 or exists(
       select 1 from private.execution_node_route_jobs route_job
        where route_job.workspace_id=j.workspace_id and route_job.execution_job_id=j.execution_job_id
          and route_job.plan_execution_id=j.plan_execution_id and route_job.state='authorized'
          and route_job.authorization_digest is not null))
   order by j.ready_at,j.node_ordinal,j.created_at,j.execution_job_id
   limit 1 for update of j,r,l,q skip locked;
  if not found then return null; end if;
  update private.execution_node_jobs j set state='leased',lease_owner=p_worker,
    lease_until=least(clock_timestamp()+make_interval(secs=>p_lease_seconds),
      (select n.deadline_at from public.route_bound_nodes n where n.workspace_id=v_job.workspace_id
       and n.route_binding_id=v_job.route_binding_id and n.run_id=v_job.run_id and n.lane_id=v_job.lane_id
       and n.stage_generation=v_job.stage_generation and n.node_id=v_job.node_id)),
    fence=j.fence+1,attempts=j.attempts+1
   where j.workspace_id=v_job.workspace_id and j.execution_job_id=v_job.execution_job_id returning * into v_job;
  if v_job.lease_until<=clock_timestamp() then
    update private.execution_node_jobs set state='recovery_required',lease_owner=null,lease_until=null,
      reason_code='NODE_DEADLINE_EXPIRED',finished_at=clock_timestamp()
     where workspace_id=v_job.workspace_id and execution_job_id=v_job.execution_job_id;
    insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
      run_id,lane_id,stage_generation,node_id,event_type,lease_fence,reason_code)
    values(v_job.workspace_id,v_job.execution_job_id,v_job.route_binding_id,v_job.run_id,v_job.lane_id,
      v_job.stage_generation,v_job.node_id,'recovery_required',v_job.fence,'NODE_DEADLINE_EXPIRED');
    return null;
  end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence)
  values(v_job.workspace_id,v_job.execution_job_id,v_job.route_binding_id,v_job.run_id,v_job.lane_id,
    v_job.stage_generation,v_job.node_id,'claimed',v_job.fence);
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,
    'workspaceId',v_job.workspace_id,'routeOutboxId',v_job.route_outbox_id,
    'routeBindingId',v_job.route_binding_id,'routeDecisionId',v_job.route_decision_id,
    'runId',v_job.run_id,'laneId',v_job.lane_id,'stageGeneration',v_job.stage_generation,
    'nodeId',v_job.node_id,'nodeOrdinal',v_job.node_ordinal,'executionKind',v_job.execution_kind,
    'dependsOn',to_jsonb(v_job.depends_on),'leaseFence',v_job.fence::text,
    'leaseUntilUtc',to_char(v_job.lease_until at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'attempt',v_job.attempts);
end
$$;

alter function private.claim_execution_node_job(uuid,integer) owner to noitra_rpc_owner;
revoke all on function private.execution_node_route_predecessors_ready_v1(uuid,uuid,uuid,uuid,bigint,text[])
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.materialize_execution_node_route_jobs_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.activate_execution_node_route_job_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
revoke all on function private.claim_execution_node_route_job_v1(uuid,integer)
  from public,anon,authenticated,noitra_web;
revoke all on function private.read_execution_node_route_job_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web;
revoke all on function private.renew_execution_node_route_job_v1(uuid,uuid,uuid,bigint,integer)
  from public,anon,authenticated,noitra_web;
revoke all on function private.recover_expired_execution_node_route_jobs_v1(integer)
  from public,anon,authenticated,noitra_web,noitra_worker;
grant execute on function private.claim_execution_node_route_job_v1(uuid,integer) to noitra_worker;
grant execute on function private.read_execution_node_route_job_v1(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.renew_execution_node_route_job_v1(uuid,uuid,uuid,bigint,integer) to noitra_worker;
grant execute on function private.recover_expired_execution_node_route_jobs_v1(integer) to noitra_worker;
alter function private.execution_node_route_predecessors_ready_v1(uuid,uuid,uuid,uuid,bigint,text[])
  owner to noitra_rpc_owner;
alter function private.materialize_execution_node_route_jobs_v1() owner to noitra_rpc_owner;
alter function private.activate_execution_node_route_job_v1() owner to noitra_rpc_owner;
alter function private.claim_execution_node_route_job_v1(uuid,integer) owner to noitra_rpc_owner;
alter function private.read_execution_node_route_job_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.renew_execution_node_route_job_v1(uuid,uuid,uuid,bigint,integer) owner to noitra_rpc_owner;
alter function private.recover_expired_execution_node_route_jobs_v1(integer) owner to noitra_rpc_owner;
reset role;
create trigger zzzz_materialize_execution_node_route_jobs
  after insert on private.route_execution_outbox for each row
  execute function private.materialize_execution_node_route_jobs_v1();
create trigger execution_node_route_job_dependency_ready
  after update of state on private.execution_node_jobs for each row
  when (old.state is distinct from new.state) execute function private.activate_execution_node_route_job_v1();

commit;
