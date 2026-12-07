-- Give each admitted planned DAG a stable identity independent of its eventual
-- node routes. Existing V1 route bindings remain authoritative during rollout.
begin;

grant select, references on public.route_bindings, public.route_decisions to noitra_rpc_owner;
grant select on private.route_execution_outbox to noitra_rpc_owner;
grant execute on function private.reject_append_only_change() to noitra_rpc_owner;
grant select, update on private.execution_node_jobs to noitra_rpc_owner;
grant select, insert, update on private.execution_node_artifacts to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.execution_plan_instances (
  workspace_id uuid not null,
  plan_execution_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  origin_stage_generation bigint not null check (origin_stage_generation between 1 and 2147483647),
  route_binding_id uuid not null,
  route_decision_id uuid not null,
  plan_digest text not null check (plan_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, plan_execution_id),
  unique (workspace_id, run_id, lane_id),
  unique (workspace_id, plan_execution_id, run_id, lane_id),
  unique (workspace_id, route_binding_id),
  foreign key (workspace_id, route_binding_id, run_id, lane_id, origin_stage_generation)
    references public.route_bindings(workspace_id, route_binding_id, run_id, lane_id, stage_generation)
    on delete restrict,
  foreign key (workspace_id, run_id, lane_id, origin_stage_generation, route_decision_id)
    references public.route_decisions(workspace_id, run_id, lane_id, stage_generation, route_decision_id)
    on delete restrict
);
create trigger execution_plan_instances_append_only
  before update or delete on private.execution_plan_instances
  for each row execute function private.reject_append_only_change();
alter table private.execution_plan_instances enable row level security;
revoke all on private.execution_plan_instances
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.execution_plan_instances to noitra_rpc_owner;
grant references on private.execution_plan_instances to postgres;

do $$
begin
  if exists(
    select 1 from public.route_bindings b
    join public.route_decisions d on d.workspace_id=b.workspace_id
      and d.route_decision_id=b.route_decision_id and d.run_id=b.run_id
      and d.lane_id=b.lane_id and d.stage_generation=b.stage_generation
    where d.decision_kind='search' and d.plan_digest is not null
      and d.decision_input #>> '{plan,digest}' = d.plan_digest
    group by b.workspace_id,b.run_id,b.lane_id
    having count(distinct d.plan_digest)>1
  ) then
    raise exception 'EXECUTION_PLAN_INSTANCE_DIGESTS_DISAGREE' using errcode='23514';
  end if;
end
$$;

insert into private.execution_plan_instances(
  workspace_id, run_id, lane_id, origin_stage_generation, route_binding_id, route_decision_id, plan_digest
)
select distinct on (b.workspace_id,b.run_id,b.lane_id)
  b.workspace_id, b.run_id, b.lane_id, b.stage_generation, b.route_binding_id,
  d.route_decision_id, d.decision_input #>> '{plan,digest}'
  from public.route_bindings b
  join public.route_decisions d on d.workspace_id=b.workspace_id
    and d.route_decision_id=b.route_decision_id and d.run_id=b.run_id
    and d.lane_id=b.lane_id and d.stage_generation=b.stage_generation
 where d.decision_kind='search' and d.plan_digest is not null
   and d.decision_input #>> '{plan,digest}' = d.plan_digest
 order by b.workspace_id,b.run_id,b.lane_id,b.stage_generation,b.route_binding_id;

-- The node-queue table is intentionally owned by postgres, unlike the
-- artifact table. Perform its structural change under the migration role.
reset role;
alter table private.execution_node_jobs add column plan_execution_id uuid;
update private.execution_node_jobs j set plan_execution_id=i.plan_execution_id
  from public.route_bindings b
  join public.route_decisions d on d.workspace_id=b.workspace_id
    and d.route_decision_id=b.route_decision_id and d.run_id=b.run_id
    and d.lane_id=b.lane_id and d.stage_generation=b.stage_generation
  join private.execution_plan_instances i on i.workspace_id=b.workspace_id
    and i.run_id=b.run_id and i.lane_id=b.lane_id and i.plan_digest=d.plan_digest
 where b.workspace_id=j.workspace_id and b.route_binding_id=j.route_binding_id
   and b.run_id=j.run_id and b.lane_id=j.lane_id and b.stage_generation=j.stage_generation
   and d.decision_kind='search' and d.plan_digest is not null
   and d.decision_input #>> '{plan,digest}'=d.plan_digest;
alter table private.execution_node_jobs
  add constraint execution_node_jobs_plan_instance_fk
    foreign key (workspace_id, plan_execution_id, run_id, lane_id)
    references private.execution_plan_instances(workspace_id, plan_execution_id, run_id, lane_id)
    on delete restrict;
create index execution_node_jobs_plan_instance
  on private.execution_node_jobs(workspace_id, plan_execution_id, node_ordinal, node_id)
  where plan_execution_id is not null;

set local role noitra_rpc_owner;
alter table private.execution_node_artifacts add column plan_execution_id uuid;
update private.execution_node_artifacts a set plan_execution_id=j.plan_execution_id
  from private.execution_node_jobs j
 where j.workspace_id=a.workspace_id and j.execution_job_id=a.execution_job_id
   and j.route_binding_id=a.route_binding_id and j.run_id=a.run_id and j.lane_id=a.lane_id
   and j.stage_generation=a.stage_generation and j.node_id=a.node_id;
do $$
begin
  if exists(select 1 from private.execution_node_artifacts where plan_execution_id is null) then
    raise exception 'EXECUTION_PLAN_INSTANCE_BACKFILL_INCOMPLETE' using errcode='23514';
  end if;
end
$$;
alter table private.execution_node_artifacts alter column plan_execution_id set not null;
alter table private.execution_node_artifacts
  add constraint execution_node_artifacts_plan_instance_fk
    foreign key (workspace_id, plan_execution_id, run_id, lane_id)
    references private.execution_plan_instances(workspace_id, plan_execution_id, run_id, lane_id)
    on delete restrict;
create index execution_node_artifacts_plan_instance
  on private.execution_node_artifacts(workspace_id, plan_execution_id, node_id);

create function private.bind_execution_node_artifact_plan_instance_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_plan_execution_id uuid;
begin
  select j.plan_execution_id into v_plan_execution_id
    from private.execution_node_jobs j
   where j.workspace_id=new.workspace_id and j.execution_job_id=new.execution_job_id
     and j.route_binding_id=new.route_binding_id and j.run_id=new.run_id and j.lane_id=new.lane_id
     and j.stage_generation=new.stage_generation and j.node_id=new.node_id;
  if not found or v_plan_execution_id is null
     or (new.plan_execution_id is not null and new.plan_execution_id<>v_plan_execution_id) then
    raise exception 'EXECUTION_PLAN_INSTANCE_MISMATCH' using errcode='23514';
  end if;
  new.plan_execution_id := v_plan_execution_id;
  return new;
end
$$;
alter function private.bind_execution_node_artifact_plan_instance_v1() owner to noitra_rpc_owner;
revoke all on function private.bind_execution_node_artifact_plan_instance_v1()
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
create trigger zz_execution_node_artifact_plan_instance
  before insert on private.execution_node_artifacts
  for each row execute function private.bind_execution_node_artifact_plan_instance_v1();

create function private.attach_execution_plan_instance_to_outbox_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_decision public.route_decisions%rowtype;
  v_plan_execution_id uuid;
  v_plan_digest text;
  v_expected_nodes integer;
  v_updated_nodes integer;
begin
  select d.* into v_decision
    from public.route_bindings b
    join public.route_decisions d on d.workspace_id=b.workspace_id
      and d.route_decision_id=b.route_decision_id and d.run_id=b.run_id
      and d.lane_id=b.lane_id and d.stage_generation=b.stage_generation
   where b.workspace_id=new.workspace_id and b.route_binding_id=new.route_binding_id
     and b.run_id=new.run_id and b.lane_id=new.lane_id and b.stage_generation=new.stage_generation;
  if not found or v_decision.decision_kind<>'search' then return new; end if;

  if jsonb_typeof(v_decision.decision_input #> '{plan,body,nodes}') is distinct from 'array' then
    raise exception 'EXECUTION_PLAN_INSTANCE_SOURCE_INVALID' using errcode='23514';
  end if;
  v_plan_digest := v_decision.decision_input #>> '{plan,digest}';
  v_expected_nodes := jsonb_array_length(v_decision.decision_input #> '{plan,body,nodes}');
  if v_plan_digest is null or v_plan_digest !~ '^[0-9a-f]{64}$'
     or v_decision.plan_digest is distinct from v_plan_digest
     or v_expected_nodes not between 1 and 16 then
    raise exception 'EXECUTION_PLAN_INSTANCE_SOURCE_INVALID' using errcode='23514';
  end if;

  insert into private.execution_plan_instances(
    workspace_id,run_id,lane_id,origin_stage_generation,route_binding_id,route_decision_id,plan_digest
  ) values(new.workspace_id,new.run_id,new.lane_id,new.stage_generation,new.route_binding_id,
    v_decision.route_decision_id,v_plan_digest)
  on conflict (workspace_id,run_id,lane_id) do nothing;

  select i.plan_execution_id into v_plan_execution_id
    from private.execution_plan_instances i
   where i.workspace_id=new.workspace_id and i.run_id=new.run_id and i.lane_id=new.lane_id
     and i.plan_digest=v_plan_digest;
  if not found then raise exception 'EXECUTION_PLAN_INSTANCE_CONFLICT' using errcode='23514'; end if;

  update private.execution_node_jobs j set plan_execution_id=v_plan_execution_id
   where j.workspace_id=new.workspace_id and j.route_binding_id=new.route_binding_id
     and j.run_id=new.run_id and j.lane_id=new.lane_id and j.stage_generation=new.stage_generation
     and j.plan_execution_id is null;
  get diagnostics v_updated_nodes=row_count;
  if v_updated_nodes<>v_expected_nodes and not exists(
    select 1 from private.execution_node_jobs j where j.workspace_id=new.workspace_id
      and j.route_binding_id=new.route_binding_id and j.run_id=new.run_id and j.lane_id=new.lane_id
      and j.stage_generation=new.stage_generation and j.plan_execution_id=v_plan_execution_id
    having count(*)=v_expected_nodes
  ) then
    raise exception 'EXECUTION_PLAN_INSTANCE_NODE_SET_MISMATCH' using errcode='23514';
  end if;
  return new;
end
$$;
alter function private.attach_execution_plan_instance_to_outbox_v1() owner to noitra_rpc_owner;
revoke all on function private.attach_execution_plan_instance_to_outbox_v1()
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant execute on function private.attach_execution_plan_instance_to_outbox_v1() to noitra_rpc_owner, postgres;
reset role;
create trigger zz_attach_execution_plan_instance_to_outbox
  after insert on private.route_execution_outbox
  for each row execute function private.attach_execution_plan_instance_to_outbox_v1();

grant select on private.execution_plan_instances to noitra_worker;
reset role;
commit;
