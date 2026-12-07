-- Read the evaluation profile from the approved immutable assessment policy
-- under the current planning lease. No profile is synthesized by the worker.
begin;

grant select on public.runs, public.policy_revisions, public.assessment_policy_live_status,
  private.planning_jobs, private.context_scopes to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_planning_evaluation_profile_v1(
  p_worker uuid, p_workspace_id uuid, p_planning_job_id uuid, p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_job private.planning_jobs%rowtype;
  v_scope private.context_scopes%rowtype;
  v_policy public.policy_revisions%rowtype;
  v_profile jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_planning_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_PLANNING_EVALUATION_PROFILE_REQUEST' using errcode = 'P0001';
  end if;

  select r.* into v_run from public.runs r
   join private.planning_jobs j on j.workspace_id=r.workspace_id and j.run_id=r.id
   where j.workspace_id=p_workspace_id and j.planning_job_id=p_planning_job_id for share of r;
  if not found or v_run.status not in ('queued','running')
     or v_run.manifest->>'profile' is distinct from 'live' then
    raise exception 'PLANNING_RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_job from private.planning_jobs j
   where j.workspace_id=p_workspace_id and j.planning_job_id=p_planning_job_id for share;
  if not found or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_scope from private.context_scopes s
   where s.workspace_id=p_workspace_id and s.run_id=v_job.run_id and s.lane_id=v_job.lane_id
     and s.stage_generation=v_job.stage_generation for share;
  if not found or v_scope.policy_revision_id is null then
    raise exception 'PLANNING_SCOPE_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select p.* into v_policy from public.policy_revisions p
   join public.assessment_policy_live_status s on s.policy_revision_id=p.id and s.status='active'
   where p.id=v_scope.policy_revision_id and p.state='approved' for share of p,s;
  if not found then raise exception 'POLICY_REVOKED' using errcode = 'P0001'; end if;

  v_profile := v_policy.policy->'evaluationProfile';
  if v_profile = 'null'::jsonb then return null; end if;
  return v_profile;
end
$$;

alter function private.read_planning_evaluation_profile_v1(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.read_planning_evaluation_profile_v1(uuid,uuid,uuid,bigint)
  from public, anon, authenticated, noitra_web, noitra_registry_operator, noitra_verifier;
grant execute on function private.read_planning_evaluation_profile_v1(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
