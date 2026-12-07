-- N4-03 worker-only read of the exact input pinned to a leased assessment job.
-- The returned payload is untrusted input; callers must validate its schema and
-- recompute its canonical digest before using it for assessment.

create function private.read_assessment_input(
  p_worker uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_job_id uuid,
  p_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_job public.assessment_orchestration_jobs%rowtype;
  v_pins public.assessment_pipeline_pins%rowtype;
  v_payload jsonb;
  v_snapshot_digest text;
  v_policy_revision text;
  v_taxonomy_revision text;
  v_lane_kind text;
begin
  if p_worker is null or p_workspace_id is null or p_run_id is null
     or p_job_id is null or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  -- Match the run-first lock order used by assessment publication.
  select * into v_run from public.runs r
   where r.workspace_id = p_workspace_id and r.id = p_run_id for share;
  if not found or v_run.status not in ('queued', 'running')
     or v_run.manifest->>'profile' is distinct from 'live' then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_job from public.assessment_orchestration_jobs j
   where j.workspace_id = p_workspace_id and j.id = p_job_id for share;
  if not found or v_job.run_id <> p_run_id
     or v_job.job_kind not in ('preflight', 'assessment')
     or v_job.state <> 'leased' or v_job.lease_owner <> p_worker
     or v_job.fence <> p_fence or v_job.lease_until <= clock_timestamp() then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  select * into v_pins from public.assessment_pipeline_pins p
   where p.workspace_id = p_workspace_id and p.run_id = p_run_id for share;
  if not found or v_pins.input_digest !~ '^[0-9a-f]{64}$'
     or v_run.manifest->>'inputDigest' is distinct from v_pins.input_digest then
    raise exception 'INPUT_INTEGRITY_FAILED' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.policy_revisions p
    join public.assessment_policy_live_status s on s.policy_revision_id = p.id
    where p.id = v_pins.policy_revision_id and p.state = 'approved' and s.status = 'active'
  ) then
    raise exception 'POLICY_REVOKED' using errcode = 'P0001';
  end if;

  select p.revision into v_policy_revision from public.policy_revisions p
   where p.id = v_pins.policy_revision_id;
  select t.revision into v_taxonomy_revision from public.assessment_taxonomy_revisions t
   where t.id = v_pins.taxonomy_revision_id;
  if v_policy_revision is null or v_taxonomy_revision is null then
    raise exception 'PIN_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if v_job.job_kind = 'assessment' then
    select l.kind into v_lane_kind from public.run_lanes l
     where l.workspace_id = p_workspace_id and l.run_id = p_run_id and l.id = v_job.lane_id;
    if v_lane_kind not in ('soul', 'noitra') then
      raise exception 'LANE_FORBIDDEN' using errcode = 'P0001';
    end if;
  end if;

  select i.payload, i.digest into v_payload, v_snapshot_digest
    from public.input_snapshots i
   where i.workspace_id = p_workspace_id and i.id = v_run.input_id;
  if not found or v_snapshot_digest is distinct from v_pins.input_digest
     or jsonb_typeof(v_payload) is distinct from 'object' then
    raise exception 'INPUT_INTEGRITY_FAILED' using errcode = 'P0001';
  end if;

  return jsonb_build_object(
    'schemaVersion', 1,
    'workspaceId', p_workspace_id,
    'runId', p_run_id,
    'jobId', p_job_id,
    'jobKind', v_job.job_kind,
    'laneId', v_job.lane_id,
    'laneKind', v_lane_kind,
    'stageGeneration', v_job.stage_generation::text,
    'fence', v_job.fence::text,
    'inputDigest', v_pins.input_digest,
    'inputPayload', v_payload,
    'policyRevisionId', v_pins.policy_revision_id,
    'policyRevision', v_policy_revision,
    'taxonomyRevisionId', v_pins.taxonomy_revision_id,
    'taxonomyRevision', v_taxonomy_revision
  );
end
$$;

revoke all on function private.read_assessment_input(uuid, uuid, uuid, uuid, bigint)
  from public, anon, authenticated, noitra_web;
grant execute on function private.read_assessment_input(uuid, uuid, uuid, uuid, bigint)
  to noitra_worker;
alter function private.read_assessment_input(uuid, uuid, uuid, uuid, bigint)
  owner to noitra_rpc_owner;
