-- Keep PostgreSQL bigint lease counters exact across the JSON/JavaScript boundary.
-- This RPC intentionally excludes fixture runs: fixture execution remains isolated
-- from the deterministic assessment worker until live admission is implemented.

set local role noitra_rpc_owner;

create or replace function private.claim_assessment_orchestration_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.assessment_orchestration_jobs%rowtype;
  v_pins public.assessment_pipeline_pins%rowtype;
  v_lane_kind text;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job from public.assessment_orchestration_jobs j
   join public.assessment_pipeline_pins pin
     on pin.workspace_id = j.workspace_id and pin.run_id = j.run_id
   join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   join public.policy_revisions policy on policy.id = pin.policy_revision_id
   join public.assessment_policy_live_status live on live.policy_revision_id = policy.id
   where (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and r.status in ('queued', 'running')
     and r.manifest->>'profile' = 'live'
     and policy.state = 'approved' and live.status = 'active'
     and j.attempts < 3
     and (j.job_kind = 'preflight' or exists (
       select 1 from public.assessment_preflight_results p
        where p.workspace_id = j.workspace_id and p.run_id = j.run_id
          and p.is_winner and p.disposition = 'allowed'
     ))
     and j.job_kind in ('preflight', 'assessment')
   order by j.ready_at, j.created_at, j.id
   limit 1 for update skip locked;
  if not found then return null; end if;

  update public.assessment_orchestration_jobs
     set state = 'leased', lease_owner = p_worker,
         lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
         fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and id = v_job.id returning * into v_job;
  select * into v_pins from public.assessment_pipeline_pins p
   where p.workspace_id = v_job.workspace_id and p.run_id = v_job.run_id;
  if v_job.job_kind = 'assessment' then
    select l.kind into v_lane_kind from public.run_lanes l
     where l.workspace_id = v_job.workspace_id and l.run_id = v_job.run_id and l.id = v_job.lane_id;
    if v_lane_kind not in ('soul', 'noitra') then
      raise exception 'LANE_FORBIDDEN' using errcode = 'P0001';
    end if;
  end if;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence, event_type, actor_id)
  values (v_job.workspace_id, v_job.run_id, v_job.id, v_job.fence, 'claimed', p_worker);
  return jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', v_job.workspace_id,
    'runId', v_job.run_id,
    'jobId', v_job.id,
    'jobKind', v_job.job_kind,
    'laneId', v_job.lane_id,
    'laneKind', v_lane_kind,
    'stageGeneration', v_job.stage_generation::text,
    'fence', v_job.fence::text,
    'inputDigest', v_pins.input_digest,
    'policyRevisionId', v_pins.policy_revision_id,
    'taxonomyRevisionId', v_pins.taxonomy_revision_id
  );
end
$$;

revoke all on function private.claim_assessment_orchestration_job(uuid, integer)
  from public, anon, authenticated, noitra_web;
grant execute on function private.claim_assessment_orchestration_job(uuid, integer)
  to noitra_worker;
alter function private.claim_assessment_orchestration_job(uuid, integer)
  owner to noitra_rpc_owner;

reset role;
