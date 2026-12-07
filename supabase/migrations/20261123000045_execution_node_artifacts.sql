-- Persist immutable, plan-bound per-node output manifests and expose predecessor
-- manifests only to the current lease. Storage bytes are independently verified
-- by the trusted worker before persistence and again after each read.
begin;

grant select, insert on private.execution_node_jobs to noitra_rpc_owner;
grant references on private.execution_node_jobs to noitra_rpc_owner;
grant select, insert on private.execution_node_job_events to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.workspaces,
  public.memberships, public.route_bindings, public.route_bound_nodes, public.route_decisions,
  public.route_binding_invalidation_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.execution_node_artifacts (
  workspace_id uuid not null,
  execution_job_id uuid not null,
  route_binding_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  node_id text not null check (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  artifact_id uuid not null,
  plan_digest text not null check (plan_digest ~ '^[0-9a-f]{64}$'),
  artifact_digest text not null check (artifact_digest ~ '^[0-9a-f]{64}$'),
  artifact_manifest jsonb not null check (jsonb_typeof(artifact_manifest) = 'object'
    and octet_length(convert_to(artifact_manifest::text,'UTF8')) <= 65536),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 65536),
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, execution_job_id),
  unique (workspace_id, route_binding_id, artifact_id),
  foreign key (workspace_id, execution_job_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    references private.execution_node_jobs(workspace_id, execution_job_id, route_binding_id, run_id, lane_id, stage_generation, node_id)
    on delete restrict,
  check (artifact_manifest->>'schemaVersion' = '1'
    and artifact_manifest->>'digest' = artifact_digest
    and artifact_manifest->'body'->>'artifactId' = artifact_id::text
    and artifact_manifest->'body'->>'workspaceId' = workspace_id::text
    and artifact_manifest->'body'->>'runId' = run_id::text
    and artifact_manifest->'body'->>'laneId' = lane_id::text
    and artifact_manifest->'body'->>'routeBindingId' = route_binding_id::text
    and artifact_manifest->'body'->>'stageGeneration' = stage_generation::text
    and artifact_manifest->'body'->>'executionJobId' = execution_job_id::text
    and artifact_manifest->'body'->>'nodeId' = node_id
    and artifact_manifest->'body'->>'planDigest' = plan_digest
    and encode(extensions.digest(canonical_body,'sha256'),'hex') = artifact_digest
    and convert_from(canonical_body,'UTF8')::jsonb = artifact_manifest->'body')
);
create index execution_node_artifacts_route_node
  on private.execution_node_artifacts(workspace_id, route_binding_id, node_id);
create trigger execution_node_artifacts_append_only
  before update or delete on private.execution_node_artifacts
  for each row execute function private.reject_append_only_change();
alter table private.execution_node_artifacts enable row level security;
revoke all on private.execution_node_artifacts
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.execution_node_artifacts to noitra_rpc_owner;

create function private.persist_execution_node_artifact_v1(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint,
  p_manifest jsonb, p_canonical_body bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_body jsonb;
  v_plan jsonb;
  v_plan_digest text;
  v_node jsonb;
  v_existing private.execution_node_artifacts%rowtype;
  v_expected_count integer;
  v_actual_count integer;
  v_digest text;
  v_artifact_id uuid;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null or p_fence is null or p_fence < 1
     or jsonb_typeof(p_manifest) is distinct from 'object'
     or p_manifest - array['schemaVersion','body','digest']::text[] <> '{}'::jsonb
     or p_manifest->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_manifest->'body') is distinct from 'object'
     or p_manifest->'body' - array['schemaVersion','artifactId','workspaceId','runId','laneId','routeBindingId',
       'stageGeneration','executionJobId','nodeId','nodeKind','planDigest','inputArtifacts','outputs','createdAtUtc']::text[] <> '{}'::jsonb
     or p_manifest->'body' ?& array['schemaVersion','artifactId','workspaceId','runId','laneId','routeBindingId',
       'stageGeneration','executionJobId','nodeId','nodeKind','planDigest','inputArtifacts','outputs','createdAtUtc'] is not true
     or jsonb_typeof(p_manifest->'body'->'inputArtifacts') is distinct from 'array'
     or jsonb_typeof(p_manifest->'body'->'outputs') is distinct from 'array'
     or octet_length(p_canonical_body) not between 1 and 65536
     or convert_from(p_canonical_body,'UTF8')::jsonb <> p_manifest->'body'
     or encode(extensions.digest(p_canonical_body,'sha256'),'hex') is distinct from p_manifest->>'digest' then
    raise exception 'INVALID_EXECUTION_NODE_ARTIFACT' using errcode = '23514';
  end if;
  v_body := p_manifest->'body';
  v_digest := p_manifest->>'digest';
  v_artifact_id := (v_body->>'artifactId')::uuid;

  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp()
     or v_job.run_id::text is distinct from v_body->>'runId'
     or v_job.lane_id::text is distinct from v_body->>'laneId'
     or v_job.route_binding_id::text is distinct from v_body->>'routeBindingId'
     or v_job.stage_generation::text is distinct from v_body->>'stageGeneration'
     or v_job.node_id is distinct from v_body->>'nodeId'
     or v_job.execution_kind not in ('local','model') then
    raise exception 'EXECUTION_NODE_ARTIFACT_LEASE_LOST' using errcode = 'P0001';
  end if;
  if v_body->>'schemaVersion' is distinct from '1'
     or v_body->>'workspaceId' is distinct from p_workspace_id::text
     or v_body->>'executionJobId' is distinct from p_execution_job_id::text
     or v_body->>'planDigest' is null or v_body->>'planDigest' !~ '^[0-9a-f]{64}$'
     or v_body->>'nodeKind' is null
     or v_body->>'nodeKind' not in ('read_evidence','local_transform','generate','verify','render','assemble','select')
     or jsonb_array_length(v_body->'outputs') not between 1 and 16
     or jsonb_array_length(v_body->'inputArtifacts') > 32 then
    raise exception 'INVALID_EXECUTION_NODE_ARTIFACT' using errcode = '23514';
  end if;

  select r.* into v_run from public.runs r where r.workspace_id=p_workspace_id and r.id=v_job.run_id for share;
  if not found or v_run.status not in ('queued','running')
     or not exists (select 1 from public.workspaces w where w.id=p_workspace_id and w.state='active')
     or not exists (select 1 from public.memberships m where m.workspace_id=p_workspace_id
       and m.user_id=v_run.user_id and m.state='active')
     or not exists (select 1 from public.run_lanes l where l.workspace_id=p_workspace_id
       and l.run_id=v_job.run_id and l.id=v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q where q.workspace_id=p_workspace_id and q.run_id=v_job.run_id
       and q.lane_id=v_job.lane_id and q.state='ready' and q.gate_state='execution')
     or exists (select 1 from public.route_binding_invalidation_events x where x.workspace_id=p_workspace_id
       and x.route_binding_id=v_job.route_binding_id and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id
       and x.stage_generation=v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select b.* into v_binding from public.route_bindings b
   where b.workspace_id=p_workspace_id and b.route_binding_id=v_job.route_binding_id
     and b.run_id=v_job.run_id and b.lane_id=v_job.lane_id and b.stage_generation=v_job.stage_generation for share;
  if not found or v_binding.route_decision_id <> v_job.route_decision_id then
    raise exception 'ROUTE_BINDING_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id=p_workspace_id and d.route_decision_id=v_job.route_decision_id
     and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id and d.stage_generation=v_job.stage_generation for share;
  if not found or v_decision.status not in ('selected','selected_approximate')
     or v_decision.route_decision_id <> v_binding.route_decision_id then
    raise exception 'ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_plan := v_decision.decision_input #> '{plan,body}';
  v_plan_digest := v_decision.decision_input #>> '{plan,digest}';
  select n.value into v_node from jsonb_array_elements(v_plan->'nodes') n(value)
   where n.value->>'id'=v_job.node_id;
  if v_plan is null or v_plan_digest is distinct from v_body->>'planDigest'
     or v_node is null or v_node->>'kind' is distinct from v_body->>'nodeKind' then
    raise exception 'EXECUTION_NODE_ARTIFACT_PLAN_MISMATCH' using errcode = '23514';
  end if;

  v_expected_count := jsonb_array_length(v_node->'outputs');
  select count(*)::integer into v_actual_count
    from jsonb_array_elements(v_body->'outputs') o(value)
   where jsonb_typeof(o.value)='object'
     and o.value - array['port','schemaRef','objectRef','declaredMediaType','contentSha256','byteLength','schemaValidation']::text[] = '{}'::jsonb
     and o.value ?& array['port','schemaRef','objectRef','declaredMediaType','contentSha256','byteLength','schemaValidation']
     and o.value->>'contentSha256' ~ '^[0-9a-f]{64}$'
     and o.value->>'byteLength' ~ '^[1-9][0-9]{0,6}$'
     and (o.value->>'byteLength')::integer <= 2097152
     and o.value->>'declaredMediaType' in ('text/plain','application/json')
     and o.value->>'objectRef' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
     and o.value->'schemaValidation'->>'verdict'='pass'
     and o.value->'schemaValidation'->>'validatedContentSha256'=o.value->>'contentSha256'
     and jsonb_typeof(o.value->'schemaValidation')='object'
     and o.value->'schemaValidation' - array['schemaDigest','validatorRevision','validatedContentSha256','verdict']::text[] = '{}'::jsonb
     and o.value->'schemaValidation' ?& array['schemaDigest','validatorRevision','validatedContentSha256','verdict']
     and o.value->'schemaValidation'->>'schemaDigest' ~ '^[0-9a-f]{64}$'
     and o.value->'schemaValidation'->>'validatorRevision' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
     and exists(select 1 from jsonb_array_elements(v_node->'outputs') p(value)
       where p.value->>'port'=o.value->>'port' and p.value->>'schemaRef'=o.value->>'schemaRef');
  if v_expected_count is distinct from v_actual_count
     or v_actual_count <> jsonb_array_length(v_body->'outputs')
     or exists(select 1 from jsonb_array_elements(v_node->'outputs') p(value)
       where not exists(select 1 from jsonb_array_elements(v_body->'outputs') o(value)
         where o.value->>'port'=p.value->>'port' and o.value->>'schemaRef'=p.value->>'schemaRef'))
     or exists(select 1 from jsonb_array_elements(v_body->'outputs') o(value)
       group by o.value->>'port' having count(*)>1)
     or exists(select 1 from jsonb_array_elements(v_body->'outputs') o(value)
       group by o.value->>'objectRef' having count(*)>1)
     or (select coalesce(sum((o.value->>'byteLength')::bigint),0) from jsonb_array_elements(v_body->'outputs') o(value)) > 2097152 then
    raise exception 'EXECUTION_NODE_ARTIFACT_OUTPUTS_INVALID' using errcode = '23514';
  end if;

  -- A model node artifact may only wrap the exact current-fence, schema-validated
  -- candidate from its latest finished attempt. The worker re-reads and verifies
  -- the candidate bytes before copying them to the node-scoped immutable object.
  if v_job.execution_kind='model' and (v_node->>'kind' <> 'generate'
     or jsonb_array_length(v_body->'outputs') <> 1
     or not exists (
       select 1 from private.execution_attempts a
       where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
         and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
         and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
         and a.worker_id=p_worker and a.lease_fence=p_fence
         and a.dispatch_state='finished' and a.content_state='candidate_ready'
         and a.provider_identity_drift is false and a.candidate_manifest is not null
         and a.attempt_ordinal=(select max(latest.attempt_ordinal) from private.execution_attempts latest
           where latest.workspace_id=a.workspace_id and latest.route_binding_id=a.route_binding_id
             and latest.run_id=a.run_id and latest.lane_id=a.lane_id
             and latest.stage_generation=a.stage_generation and latest.node_id=a.node_id)
         and a.candidate_manifest->'body'->>'contentSha256'=(v_body->'outputs'->0->>'contentSha256')
         and a.candidate_manifest->'body'->>'byteLength'=(v_body->'outputs'->0->>'byteLength')
         and a.candidate_manifest->'body'->>'declaredMediaType'=(v_body->'outputs'->0->>'declaredMediaType')
         and a.candidate_manifest->'body'->'schemaValidation'=(v_body->'outputs'->0->'schemaValidation')
         and a.request_proof_body->>'outputSchemaDigest'=(v_body->'outputs'->0->'schemaValidation'->>'schemaDigest')
         and a.request_proof_body->>'outputSchemaValidatorRevision'=(v_body->'outputs'->0->'schemaValidation'->>'validatorRevision')
         and a.candidate_manifest->'body'->>'objectRef' is distinct from v_body->'outputs'->0->>'objectRef'
     )) then
    raise exception 'MODEL_NODE_CANDIDATE_ARTIFACT_MISMATCH' using errcode = '23514';
  end if;

  select count(*)::integer into v_expected_count from jsonb_array_elements(v_node->'inputs') i(value)
   where i.value->>'kind'='edge';
  if jsonb_array_length(v_body->'inputArtifacts') <> v_expected_count
     or exists(select 1 from jsonb_array_elements(v_body->'inputArtifacts') i(value)
       where jsonb_typeof(i.value) is distinct from 'object'
          or i.value - array['producerNodeId','port','artifactDigest']::text[] <> '{}'::jsonb
          or i.value ?& array['producerNodeId','port','artifactDigest'] is not true
          or i.value->>'artifactDigest' !~ '^[0-9a-f]{64}$'
          or not exists(select 1 from jsonb_array_elements(v_node->'inputs') e(value)
            where e.value->>'kind'='edge' and e.value->>'producerId'=i.value->>'producerNodeId'
              and e.value->>'port'=i.value->>'port')
          or not exists(select 1 from private.execution_node_artifacts parent
            join private.execution_node_jobs parent_job on parent_job.workspace_id=parent.workspace_id
              and parent_job.execution_job_id=parent.execution_job_id and parent_job.state='succeeded'
            where parent.workspace_id=p_workspace_id and parent.route_binding_id=v_job.route_binding_id
              and parent.run_id=v_job.run_id and parent.lane_id=v_job.lane_id
              and parent.stage_generation=v_job.stage_generation and parent.node_id=i.value->>'producerNodeId'
              and parent.artifact_digest=i.value->>'artifactDigest'
              and exists(select 1 from jsonb_array_elements(parent.artifact_manifest->'body'->'outputs') po(value)
                where po.value->>'port'=i.value->>'port')))
     or exists(select 1 from jsonb_array_elements(v_node->'inputs') e(value)
       where e.value->>'kind'='edge' and not exists(select 1 from jsonb_array_elements(v_body->'inputArtifacts') i(value)
         where i.value->>'producerNodeId'=e.value->>'producerId' and i.value->>'port'=e.value->>'port')) then
    raise exception 'EXECUTION_NODE_ARTIFACT_INPUTS_INVALID' using errcode = '23514';
  end if;

  select * into v_existing from private.execution_node_artifacts a
   where a.workspace_id=p_workspace_id and a.execution_job_id=p_execution_job_id for update;
  if found then
    if v_existing.artifact_digest <> v_digest or v_existing.canonical_body <> p_canonical_body
       or v_existing.lease_fence <> p_fence or v_existing.worker_id <> p_worker then
      raise exception 'EXECUTION_NODE_ARTIFACT_REPLAY_CONFLICT' using errcode = '23514';
    end if;
    return jsonb_build_object('schemaVersion',1,'artifactId',v_artifact_id,'digest',v_digest,'persisted',true,'replayed',true);
  end if;
  insert into private.execution_node_artifacts(workspace_id,execution_job_id,route_binding_id,run_id,lane_id,
    stage_generation,node_id,worker_id,lease_fence,artifact_id,plan_digest,artifact_digest,artifact_manifest,canonical_body)
  values(p_workspace_id,p_execution_job_id,v_job.route_binding_id,v_job.run_id,v_job.lane_id,v_job.stage_generation,
    v_job.node_id,p_worker,p_fence,v_artifact_id,v_plan_digest,v_digest,p_manifest,p_canonical_body);
  return jsonb_build_object('schemaVersion',1,'artifactId',v_artifact_id,'digest',v_digest,'persisted',true,'replayed',false);
end
$$;

create function private.read_execution_node_predecessor_artifacts_v1(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_plan jsonb;
  v_node jsonb;
  v_artifacts jsonb;
  v_expected_direct integer;
  v_ancestor_ids text[];
begin
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.fence<>p_fence
     or v_job.lease_until<=clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  select r.* into v_run from public.runs r where r.workspace_id=p_workspace_id and r.id=v_job.run_id for share;
  if not found or v_run.status not in ('queued','running')
     or not exists (select 1 from public.workspaces w where w.id=p_workspace_id and w.state='active')
     or not exists (select 1 from public.memberships m where m.workspace_id=p_workspace_id
       and m.user_id=v_run.user_id and m.state='active')
     or not exists (select 1 from public.run_lanes l where l.workspace_id=p_workspace_id
       and l.run_id=v_job.run_id and l.id=v_job.lane_id and l.status in ('queued','running'))
     or not exists (select 1 from public.jobs q where q.workspace_id=p_workspace_id and q.run_id=v_job.run_id
       and q.lane_id=v_job.lane_id and q.state='ready' and q.gate_state='execution')
     or exists (select 1 from public.route_binding_invalidation_events x where x.workspace_id=p_workspace_id
       and x.route_binding_id=v_job.route_binding_id and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id
       and x.stage_generation=v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select b.* into v_binding from public.route_bindings b
   where b.workspace_id=p_workspace_id and b.route_binding_id=v_job.route_binding_id
     and b.run_id=v_job.run_id and b.lane_id=v_job.lane_id and b.stage_generation=v_job.stage_generation for share;
  if not found or v_binding.route_decision_id <> v_job.route_decision_id then
    raise exception 'ROUTE_BINDING_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select d.* into v_decision from public.route_decisions d
   where d.workspace_id=p_workspace_id and d.route_decision_id=v_job.route_decision_id
     and d.run_id=v_job.run_id and d.lane_id=v_job.lane_id and d.stage_generation=v_job.stage_generation for share;
  if not found or v_decision.status not in ('selected','selected_approximate')
     or v_decision.route_decision_id <> v_binding.route_decision_id then
    raise exception 'ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  v_plan:=v_decision.decision_input #> '{plan,body}';
  select n.value into v_node from jsonb_array_elements(v_plan->'nodes') n(value)
   where n.value->>'id'=v_job.node_id;
  if v_node is null or v_node->'dependsOn' is distinct from to_jsonb(v_job.depends_on) then
    raise exception 'EXECUTION_NODE_INPUT_MISMATCH' using errcode = '23514';
  end if;
  select count(distinct i.value->>'producerId')::integer into v_expected_direct
    from jsonb_array_elements(v_node->'inputs') i(value) where i.value->>'kind'='edge';
  with recursive ancestors(node_id,path) as (
    select i.value->>'producerId',array[i.value->>'producerId']::text[]
      from jsonb_array_elements(v_node->'inputs') i(value) where i.value->>'kind'='edge'
    union all
    select i.value->>'producerId',a.path || (i.value->>'producerId')
      from ancestors a
      join jsonb_array_elements(v_plan->'nodes') n(value) on n.value->>'id'=a.node_id
      cross join lateral jsonb_array_elements(n.value->'inputs') i(value)
     where i.value->>'kind'='edge' and not ((i.value->>'producerId')=any(a.path))
  )
  select coalesce(array_agg(distinct node_id order by node_id),array[]::text[])
    into v_ancestor_ids from ancestors;
  if cardinality(v_ancestor_ids)>15 then
    raise exception 'EXECUTION_NODE_PREDECESSOR_LINEAGE_TOO_LARGE' using errcode = '54000';
  end if;
  if exists(select 1 from jsonb_array_elements(v_node->'inputs') i(value)
      where i.value->>'kind'='edge' and not exists(select 1 from private.execution_node_artifacts a
        join private.execution_node_jobs parent on parent.workspace_id=a.workspace_id
          and parent.execution_job_id=a.execution_job_id and parent.state='succeeded'
        where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
          and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id and a.stage_generation=v_job.stage_generation
          and a.node_id=i.value->>'producerId'
          and exists(select 1 from jsonb_array_elements(a.artifact_manifest->'body'->'outputs') o(value)
            where o.value->>'port'=i.value->>'port')))
     or (select count(distinct a.node_id)::integer from private.execution_node_artifacts a
       join private.execution_node_jobs parent on parent.workspace_id=a.workspace_id
         and parent.execution_job_id=a.execution_job_id and parent.state='succeeded'
       where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
         and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id and a.stage_generation=v_job.stage_generation
         and a.node_id in (select i.value->>'producerId' from jsonb_array_elements(v_node->'inputs') i(value)
           where i.value->>'kind'='edge')) <> v_expected_direct
     or exists(select 1 from unnest(v_ancestor_ids) expected(node_id)
       where not exists(select 1 from private.execution_node_artifacts a
         join private.execution_node_jobs parent on parent.workspace_id=a.workspace_id
           and parent.execution_job_id=a.execution_job_id and parent.state='succeeded'
        where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
          and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id and a.stage_generation=v_job.stage_generation
          and a.node_id=expected.node_id)) then
    raise exception 'EXECUTION_NODE_PREDECESSOR_ARTIFACTS_UNAVAILABLE' using errcode = '55000';
  end if;
  select coalesce(jsonb_agg(a.artifact_manifest order by a.node_id),'[]'::jsonb) into v_artifacts
    from private.execution_node_artifacts a
    join private.execution_node_jobs parent on parent.workspace_id=a.workspace_id
      and parent.execution_job_id=a.execution_job_id and parent.state='succeeded'
   where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
     and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id and a.stage_generation=v_job.stage_generation
     and a.node_id=any(v_ancestor_ids);
  if octet_length(convert_to(v_artifacts::text,'UTF8')) > 1048576 then
    raise exception 'EXECUTION_NODE_PREDECESSOR_ARTIFACTS_TOO_LARGE' using errcode = '54000';
  end if;
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,
    'leaseFence',v_job.fence::text,'artifacts',v_artifacts);
end
$$;

create function private.read_execution_node_candidate_v1(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_result jsonb;
begin
  select j.* into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for share;
  if not found or v_job.state<>'leased' or v_job.execution_kind<>'model'
     or v_job.lease_owner<>p_worker or v_job.fence<>p_fence or v_job.lease_until<=clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.runs r join public.run_lanes l
       on l.workspace_id=r.workspace_id and l.run_id=r.id
       join public.jobs q on q.workspace_id=l.workspace_id and q.run_id=l.run_id and q.lane_id=l.id
       join public.workspaces w on w.id=r.workspace_id and w.state='active'
       join public.memberships m on m.workspace_id=r.workspace_id and m.user_id=r.user_id and m.state='active'
       where r.workspace_id=p_workspace_id and r.id=v_job.run_id and r.status in ('queued','running')
         and l.id=v_job.lane_id and l.status in ('queued','running')
         and q.state='ready' and q.gate_state='execution')
     or exists(select 1 from public.route_binding_invalidation_events x
       where x.workspace_id=p_workspace_id and x.route_binding_id=v_job.route_binding_id
         and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id and x.stage_generation=v_job.stage_generation)
     or not exists(select 1 from public.route_bindings b join public.route_decisions d
       on d.workspace_id=b.workspace_id and d.route_decision_id=b.route_decision_id
       and d.run_id=b.run_id and d.lane_id=b.lane_id and d.stage_generation=b.stage_generation
       where b.workspace_id=p_workspace_id and b.route_binding_id=v_job.route_binding_id
         and b.run_id=v_job.run_id and b.lane_id=v_job.lane_id
         and b.stage_generation=v_job.stage_generation and b.route_decision_id=v_job.route_decision_id
         and d.status in ('selected','selected_approximate')) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  select a.* into v_attempt from private.execution_attempts a
   where a.workspace_id=p_workspace_id and a.route_binding_id=v_job.route_binding_id
     and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
     and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
     and a.worker_id=p_worker and a.lease_fence=p_fence
     and a.dispatch_state='finished' and a.content_state='candidate_ready'
     and a.provider_identity_drift is false and a.candidate_manifest is not null
     and a.attempt_ordinal=(select max(latest.attempt_ordinal) from private.execution_attempts latest
       where latest.workspace_id=a.workspace_id and latest.route_binding_id=a.route_binding_id
         and latest.run_id=a.run_id and latest.lane_id=a.lane_id
         and latest.stage_generation=a.stage_generation and latest.node_id=a.node_id)
   for share;
  if not found then raise exception 'EXECUTION_CANDIDATE_NOT_READY' using errcode = '55000'; end if;
  v_result:=jsonb_build_object('schemaVersion',1,'executionJobId',p_execution_job_id,
    'leaseFence',p_fence::text,'attemptId',v_attempt.attempt_id,
    'requestProof',v_attempt.request_proof_body || jsonb_build_object('digest',v_attempt.request_proof_digest),
    'candidateManifest',v_attempt.candidate_manifest);
  if octet_length(convert_to(v_result::text,'UTF8'))>65536 then
    raise exception 'EXECUTION_CANDIDATE_SOURCE_TOO_LARGE' using errcode = '54000';
  end if;
  return v_result;
end
$$;

create or replace function private.complete_execution_node_job(
  p_worker uuid, p_workspace_id uuid, p_execution_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.execution_node_jobs%rowtype; v_updated integer;
begin
  select * into v_job from private.execution_node_jobs j where j.workspace_id=p_workspace_id
    and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.runs r join public.run_lanes l
      on l.workspace_id=r.workspace_id and l.run_id=r.id
      join public.jobs q on q.workspace_id=l.workspace_id and q.run_id=l.run_id and q.lane_id=l.id
      join public.workspaces w on w.id=r.workspace_id and w.state='active'
      join public.memberships m on m.workspace_id=r.workspace_id and m.user_id=r.user_id and m.state='active'
     where r.workspace_id=p_workspace_id and r.id=v_job.run_id and r.status in ('queued','running')
       and l.id=v_job.lane_id and l.status in ('queued','running')
       and q.state='ready' and q.gate_state='execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id=p_workspace_id and x.route_binding_id=v_job.route_binding_id
         and x.run_id=v_job.run_id and x.lane_id=v_job.lane_id and x.stage_generation=v_job.stage_generation) then
    raise exception 'EXECUTION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;
  if v_job.execution_kind='model' and not exists (
    select 1 from private.execution_attempts a where a.workspace_id=p_workspace_id
      and a.route_binding_id=v_job.route_binding_id and a.run_id=v_job.run_id
      and a.lane_id=v_job.lane_id and a.stage_generation=v_job.stage_generation
      and a.node_id=v_job.node_id and a.dispatch_state='finished'
      and a.content_state='candidate_ready' and a.candidate_manifest is not null
      and a.worker_id=p_worker and a.lease_fence=p_fence
      and a.attempt_ordinal=(select max(latest.attempt_ordinal) from private.execution_attempts latest
        where latest.workspace_id=a.workspace_id and latest.route_binding_id=a.route_binding_id
          and latest.run_id=a.run_id and latest.lane_id=a.lane_id
          and latest.stage_generation=a.stage_generation and latest.node_id=a.node_id)
  ) then raise exception 'EXECUTION_CANDIDATE_NOT_READY' using errcode = '23514'; end if;
  if not exists (
    select 1 from private.execution_node_artifacts a where a.workspace_id=p_workspace_id
      and a.execution_job_id=p_execution_job_id and a.route_binding_id=v_job.route_binding_id
      and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
      and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id
      and a.worker_id=p_worker and a.lease_fence=p_fence
  ) then raise exception 'EXECUTION_NODE_ARTIFACT_NOT_READY' using errcode = '23514'; end if;
  update private.execution_node_jobs j set state='succeeded',lease_owner=null,
    lease_until=null,finished_at=clock_timestamp()
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id
     and j.state='leased' and j.lease_owner=p_worker and j.fence=p_fence;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence)
  values(v_job.workspace_id,v_job.execution_job_id,v_job.route_binding_id,v_job.run_id,
    v_job.lane_id,v_job.stage_generation,v_job.node_id,'succeeded',v_job.fence);
  with ready_nodes as (
    update private.execution_node_jobs next_node set state='ready',ready_at=clock_timestamp()
     where next_node.workspace_id=p_workspace_id and next_node.route_binding_id=v_job.route_binding_id
       and next_node.state='waiting' and v_job.node_id=any(next_node.depends_on)
       and not exists (select 1 from unnest(next_node.depends_on) dep(node_id)
         where not exists (select 1 from private.execution_node_jobs parent
           where parent.workspace_id=next_node.workspace_id and parent.route_binding_id=next_node.route_binding_id
             and parent.node_id=dep.node_id and parent.state='succeeded'))
     returning next_node.workspace_id,next_node.execution_job_id,next_node.route_binding_id,
       next_node.run_id,next_node.lane_id,next_node.stage_generation,next_node.node_id,next_node.fence
  )
  insert into private.execution_node_job_events(workspace_id,execution_job_id,route_binding_id,
    run_id,lane_id,stage_generation,node_id,event_type,lease_fence)
  select workspace_id,execution_job_id,route_binding_id,run_id,lane_id,stage_generation,node_id,'ready',fence
    from ready_nodes;
  return jsonb_build_object('schemaVersion',1,'executionJobId',v_job.execution_job_id,'state','succeeded');
end
$$;

alter function private.persist_execution_node_artifact_v1(uuid,uuid,uuid,bigint,jsonb,bytea) owner to noitra_rpc_owner;
alter function private.read_execution_node_predecessor_artifacts_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.read_execution_node_candidate_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.complete_execution_node_job(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.persist_execution_node_artifact_v1(uuid,uuid,uuid,bigint,jsonb,bytea)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
revoke all on function private.read_execution_node_predecessor_artifacts_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
revoke all on function private.read_execution_node_candidate_v1(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.persist_execution_node_artifact_v1(uuid,uuid,uuid,bigint,jsonb,bytea) to noitra_worker;
grant execute on function private.read_execution_node_predecessor_artifacts_v1(uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.read_execution_node_candidate_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
