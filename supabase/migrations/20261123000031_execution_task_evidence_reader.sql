-- Re-read exact plan/task evidence for prompt reconstruction under a model-node lease.
begin;

create function private.read_execution_task_evidence(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_refs private.plan_input_refs%rowtype;
  v_scope private.context_scopes%rowtype;
  v_pack private.context_packs%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
  v_input public.input_snapshots%rowtype;
  v_membership public.memberships%rowtype;
  v_policy_status text;
  v_plan_node jsonb;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_TASK_EVIDENCE_REQUEST' using errcode = 'P0001';
  end if;

  select * into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp()
     or v_job.execution_kind <> 'model' then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = v_job.run_id
     and r.status in ('queued','running') for share;
  if not found then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_lane from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id and l.id = v_job.lane_id
     and l.status in ('queued','running') for share;
  if not found or not exists (
    select 1 from public.jobs q where q.workspace_id = p_workspace_id and q.run_id = v_job.run_id
      and q.lane_id = v_job.lane_id and q.state = 'ready' and q.gate_state = 'execution'
  ) then raise exception 'LANE_OR_EXECUTION_GATE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select * into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = v_job.route_binding_id
     and b.run_id = v_job.run_id and b.lane_id = v_job.lane_id
     and b.stage_generation = v_job.stage_generation for share;
  if not found or exists (
    select 1 from public.route_binding_invalidation_events x
     where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
       and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
       and x.stage_generation = v_job.stage_generation
  ) then raise exception 'ROUTE_BINDING_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_decision from public.route_decisions d
   where d.workspace_id = p_workspace_id and d.route_decision_id = v_job.route_decision_id
     and d.run_id = v_job.run_id and d.lane_id = v_job.lane_id
     and d.stage_generation = v_job.stage_generation and d.status in ('selected','selected_approximate')
     and d.decision_kind = 'search' for share;
  if not found or v_binding.route_decision_id <> v_decision.route_decision_id
     or v_decision.decision_input#>>'{plan,digest}' is distinct from v_decision.plan_digest then
    raise exception 'ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select n.value into v_plan_node
    from pg_catalog.jsonb_array_elements(v_decision.decision_input#>'{plan,body,nodes}') n(value)
   where n.value->>'id' = v_job.node_id and n.value->>'kind' = 'generate';
  if v_plan_node is null or v_job.execution_kind <> 'model' then
    raise exception 'MODEL_PLAN_NODE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select refs.* into v_refs from private.plan_input_refs refs
    join private.plan_decisions pd on pd.workspace_id = refs.workspace_id
      and pd.decision_id = refs.decision_id and pd.is_winner
   where refs.workspace_id = p_workspace_id and refs.decision_id = v_decision.plan_decision_id
     and refs.run_id = v_job.run_id and refs.lane_id = v_job.lane_id
     and refs.stage_generation = v_job.stage_generation and pd.status in ('prepared','partial')
   for share of refs,pd;
  if not found then raise exception 'PLAN_INPUT_REFS_UNAVAILABLE' using errcode = 'P0001'; end if;

  select * into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.scope_id = v_refs.scope_id
     and s.run_id = v_job.run_id and s.lane_id = v_job.lane_id
     and s.stage_generation = v_job.stage_generation for share;
  if not found or v_scope.principal_id <> v_run.user_id
     or v_scope.scope_digest <> v_refs.scope_digest
     or v_scope.intake_digest <> v_refs.intake_digest
     or v_scope.assessment_digest <> v_refs.assessment_digest
     or v_scope.policy_revision_id <> v_refs.policy_revision_id
     or v_scope.membership_epoch <> v_refs.membership_epoch
     or exists (select 1 from private.context_scope_revocations x
       where x.workspace_id = p_workspace_id and x.scope_id = v_scope.scope_id) then
    raise exception 'CONTEXT_SCOPE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_membership from public.memberships m
   where m.workspace_id = p_workspace_id and m.user_id = v_run.user_id and m.state = 'active' for share;
  if not found or v_membership.epoch <> v_refs.membership_epoch
     or not exists (select 1 from public.workspaces w where w.id = p_workspace_id and w.state = 'active') then
    raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001';
  end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_refs.policy_revision_id for share;
  if v_policy_status is distinct from 'active' or not exists (
    select 1 from public.policy_revisions p where p.id = v_refs.policy_revision_id and p.state = 'approved'
  ) then raise exception 'POLICY_REVOKED' using errcode = 'P0001'; end if;

  select * into v_pack from private.context_packs p
   where p.workspace_id = p_workspace_id and p.pack_id = v_refs.pack_id
     and p.run_id = v_job.run_id and p.lane_id = v_job.lane_id
     and p.stage_generation = v_job.stage_generation and p.is_winner for share;
  if not found or v_pack.scope_id <> v_scope.scope_id or v_pack.pack_digest <> v_refs.pack_digest
     or v_pack.intake_digest <> v_refs.intake_digest or v_pack.assessment_digest <> v_refs.assessment_digest
     or v_pack.disposition not in ('ready','partial','needs_segmented_plan') then
    raise exception 'CONTEXT_PACK_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_run.kind <> 'work' and exists (
    select 1 from private.context_pack_source_refs refs
    join private.context_source_versions source on source.workspace_id = refs.workspace_id
      and source.source_version_id = refs.source_version_id
    where refs.workspace_id = p_workspace_id and refs.pack_id = v_pack.pack_id
      and source.source_kind in ('turn','memory')
  ) then raise exception 'WAR_CONTEXT_FORBIDDEN' using errcode = 'P0001'; end if;

  select * into v_assessment from public.assessment_stage_results a
   where a.workspace_id = p_workspace_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.attempt_id = v_refs.assessment_attempt_id and a.is_winner
     and a.disposition in ('proceed','proceed_with_assumption','conditional','partial','restrict')
   for share;
  if not found or v_assessment.body is null or v_assessment.body_digest <> v_refs.assessment_digest then
    raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_input from public.input_snapshots i
   where i.workspace_id = p_workspace_id and i.id = v_run.input_id for share;
  if not found or v_input.digest <> v_refs.intake_digest or v_input.payload is null
     or pg_catalog.jsonb_typeof(v_input.payload) is distinct from 'object' then
    raise exception 'SEALED_INTAKE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_result := pg_catalog.jsonb_build_object(
    'schemaVersion',1,'workspaceId',p_workspace_id,'runId',v_job.run_id,'laneId',v_job.lane_id,
    'stageGeneration',v_job.stage_generation,'leaseFence',v_job.fence::text,
    'mode',v_run.kind,'lane',v_lane.kind,'planDigest',v_decision.plan_digest,
    'intake',pg_catalog.jsonb_build_object('digest',v_input.digest,'body',v_input.payload),
    'assessment',pg_catalog.jsonb_build_object('attemptId',v_assessment.attempt_id,
      'digest',v_assessment.body_digest,'body',v_assessment.body),
    'scope',pg_catalog.jsonb_build_object('scopeId',v_scope.scope_id,'digest',v_scope.scope_digest,
      'body',v_scope.scope_body,'membershipEpoch',v_scope.membership_epoch::text),
    'contextPack',pg_catalog.jsonb_build_object('packId',v_pack.pack_id,'digest',v_pack.pack_digest,
      'disposition',v_pack.disposition,'body',v_pack.pack_body)
  );
  if pg_catalog.octet_length(pg_catalog.convert_to(v_result::text,'UTF8')) > 262144 then
    raise exception 'EXECUTION_TASK_EVIDENCE_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

alter function private.read_execution_task_evidence(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.read_execution_task_evidence(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_execution_task_evidence(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
grant select on private.execution_node_jobs,public.route_bindings,public.route_decisions,
  public.route_binding_invalidation_events,private.plan_input_refs,private.plan_decisions,
  private.context_scopes,private.context_scope_revocations,private.context_packs,
  private.context_pack_source_refs,private.context_source_versions to noitra_rpc_owner;
grant select on public.runs,public.run_lanes,public.jobs,public.memberships,public.workspaces,
  public.policy_revisions,public.assessment_policy_live_status,public.assessment_stage_results,
  public.input_snapshots to noitra_rpc_owner;

commit;
