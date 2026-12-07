-- Read only the immutable, lineage-pinned task evidence for a live route lease.
-- Context fragment bytes remain behind read_context_fragment, which rechecks
-- current source grants immediately before each materialization.

create function private.read_routing_task_evidence(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_refs private.plan_input_refs%rowtype;
  v_scope private.context_scopes%rowtype;
  v_pack private.context_packs%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
  v_input public.input_snapshots%rowtype;
  v_membership public.memberships%rowtype;
  v_policy_status text;
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  select j.* into v_job
    from private.routing_jobs j
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
   for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select r.* into v_run
    from public.runs r
    join public.quotes q on q.workspace_id = r.workspace_id and q.id = r.quote_id
      and q.consumed_run_id = r.id
   where r.workspace_id = p_workspace_id and r.id = v_job.run_id
     and r.status in ('queued','running')
   for share of r, q;
  if not found then raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001'; end if;

  select l.* into v_lane from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = v_job.run_id and l.id = v_job.lane_id
     and l.status in ('queued','running')
   for share;
  if not found then raise exception 'LANE_UNAVAILABLE' using errcode = 'P0001'; end if;

  select refs.* into v_refs from private.plan_input_refs refs
    join private.plan_decisions d on d.workspace_id = refs.workspace_id and d.decision_id = refs.decision_id
   where refs.workspace_id = p_workspace_id and refs.decision_id = v_job.plan_decision_id
     and refs.run_id = v_job.run_id and refs.lane_id = v_job.lane_id
     and refs.stage_generation = v_job.stage_generation and d.is_winner
     and d.status in ('prepared','partial')
   for share of refs, d;
  if not found then raise exception 'ROUTE_INPUT_REFS_UNAVAILABLE' using errcode = 'P0001'; end if;

  select s.* into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.scope_id = v_refs.scope_id
     and s.run_id = v_job.run_id and s.lane_id = v_job.lane_id
     and s.stage_generation = v_job.stage_generation
   for share;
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

  select m.* into v_membership from public.memberships m
   where m.workspace_id = p_workspace_id and m.user_id = v_run.user_id and m.state = 'active'
   for share;
  if not found or v_membership.epoch <> v_refs.membership_epoch then
    raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.workspaces w where w.id = p_workspace_id and w.state = 'active') then
    raise exception 'WORKSPACE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_refs.policy_revision_id
   for share;
  if v_policy_status is distinct from 'active'
     or not exists (select 1 from public.policy_revisions p
       where p.id = v_refs.policy_revision_id and p.state = 'approved') then
    raise exception 'POLICY_REVOKED' using errcode = 'P0001';
  end if;

  select p.* into v_pack from private.context_packs p
   where p.workspace_id = p_workspace_id and p.pack_id = v_refs.pack_id
     and p.run_id = v_job.run_id and p.lane_id = v_job.lane_id
     and p.stage_generation = v_job.stage_generation and p.is_winner
   for share;
  if not found or v_pack.scope_id <> v_scope.scope_id
     or v_pack.pack_digest <> v_refs.pack_digest
     or v_pack.intake_digest <> v_refs.intake_digest
     or v_pack.assessment_digest <> v_refs.assessment_digest
     or v_pack.disposition not in ('ready','partial','needs_segmented_plan') then
    raise exception 'CONTEXT_PACK_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if v_run.kind <> 'work' and exists (
    select 1 from private.context_pack_source_refs refs
    join private.context_source_versions source on source.workspace_id = refs.workspace_id
      and source.source_version_id = refs.source_version_id
    where refs.workspace_id = p_workspace_id and refs.pack_id = v_pack.pack_id
      and source.source_kind in ('turn','memory')
  ) then
    raise exception 'WAR_CONTEXT_FORBIDDEN' using errcode = 'P0001';
  end if;

  select a.* into v_assessment from public.assessment_stage_results a
   where a.workspace_id = p_workspace_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation
     and a.attempt_id = v_refs.assessment_attempt_id and a.is_winner
     and a.disposition in ('proceed','proceed_with_assumption','conditional','partial','restrict')
   for share;
  if not found or v_assessment.body is null or v_assessment.body_digest <> v_refs.assessment_digest then
    raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select input.* into v_input from public.input_snapshots input
   where input.workspace_id = p_workspace_id and input.id = v_run.input_id
   for share;
  if not found or v_input.digest <> v_refs.intake_digest or v_input.payload is null
     or pg_catalog.jsonb_typeof(v_input.payload) is distinct from 'object' then
    raise exception 'SEALED_INTAKE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  v_result := pg_catalog.jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', p_workspace_id,
    'runId', v_job.run_id,
    'laneId', v_job.lane_id,
    'routingJobId', v_job.routing_job_id,
    'stageGeneration', v_job.stage_generation,
    'fence', v_job.fence::text,
    'mode', v_run.kind,
    'lane', v_lane.kind,
    'intake', pg_catalog.jsonb_build_object('digest', v_input.digest, 'body', v_input.payload),
    'assessment', pg_catalog.jsonb_build_object('attemptId', v_assessment.attempt_id,
      'digest', v_assessment.body_digest, 'body', v_assessment.body),
    'scope', pg_catalog.jsonb_build_object('scopeId', v_scope.scope_id,
      'digest', v_scope.scope_digest, 'body', v_scope.scope_body,
      'membershipEpoch', v_scope.membership_epoch::text),
    'contextPack', pg_catalog.jsonb_build_object('packId', v_pack.pack_id,
      'digest', v_pack.pack_digest, 'disposition', v_pack.disposition, 'body', v_pack.pack_body)
  );
  if pg_catalog.octet_length(pg_catalog.convert_to(v_result::text, 'UTF8')) > 262144 then
    raise exception 'ROUTE_TASK_EVIDENCE_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

alter function private.read_routing_task_evidence(uuid, uuid, uuid, bigint) owner to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.quotes, public.input_snapshots,
  public.memberships, public.workspaces, public.policy_revisions, public.assessment_policy_live_status,
  public.assessment_stage_results to noitra_rpc_owner;
grant select on private.routing_jobs, private.plan_decisions, private.plan_input_refs,
  private.context_scopes, private.context_scope_revocations, private.context_packs,
  private.context_pack_source_refs, private.context_source_versions to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.read_routing_task_evidence(uuid, uuid, uuid, bigint)
  from public, anon, authenticated, noitra_web;
grant execute on function private.read_routing_task_evidence(uuid, uuid, uuid, bigint) to noitra_worker;
reset role;
