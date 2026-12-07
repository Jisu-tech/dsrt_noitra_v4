-- Resolve predecessor artifact pins through the immutable plan identity rather
-- than requiring every node in a DAG to share one route binding/stage.
begin;

grant select on private.execution_node_jobs, private.execution_node_artifacts to noitra_rpc_owner;
set local role noitra_rpc_owner;

create or replace function private.execution_attempt_input_artifacts_match_v1(
  p_workspace_id uuid, p_run_id uuid, p_lane_id uuid, p_route_binding_id uuid,
  p_stage_generation bigint, p_node_id text, p_worker_id uuid, p_lease_fence bigint,
  p_request_proof_body jsonb
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_expected jsonb;
  v_expected_count integer;
begin
  if p_workspace_id is null or p_run_id is null or p_lane_id is null
     or p_route_binding_id is null or p_stage_generation is null or p_node_id is null
     or p_worker_id is null or p_lease_fence is null or p_request_proof_body is null
     or jsonb_typeof(p_request_proof_body->'inputArtifacts') is distinct from 'array' then
    return false;
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.route_binding_id=p_route_binding_id
     and j.run_id=p_run_id and j.lane_id=p_lane_id and j.stage_generation=p_stage_generation
     and j.node_id=p_node_id;
  if not found or v_job.execution_kind <> 'model' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker_id or v_job.fence <> p_lease_fence
     or v_job.lease_until <= clock_timestamp() then
    return false;
  end if;

  select count(*)::integer, coalesce(jsonb_agg(jsonb_build_object(
      'nodeId',parent.node_id,'artifactDigest',artifact.artifact_digest
    ) order by parent.node_id collate "C"), '[]'::jsonb)
    into v_expected_count,v_expected
    from unnest(v_job.depends_on) dependency(node_id)
    join private.execution_node_jobs parent on parent.workspace_id=v_job.workspace_id
      and parent.plan_execution_id=v_job.plan_execution_id
      and parent.run_id=v_job.run_id and parent.lane_id=v_job.lane_id
      and parent.node_id=dependency.node_id and parent.state='succeeded'
    join private.execution_node_artifacts artifact on artifact.workspace_id=parent.workspace_id
      and artifact.execution_job_id=parent.execution_job_id
      and artifact.plan_execution_id=v_job.plan_execution_id
      and artifact.run_id=parent.run_id and artifact.lane_id=parent.lane_id
      and artifact.node_id=parent.node_id;

  return v_expected_count = cardinality(v_job.depends_on)
    and p_request_proof_body->'inputArtifacts' = v_expected;
end
$$;

alter function private.execution_attempt_input_artifacts_match_v1(uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,jsonb)
  owner to noitra_rpc_owner;
revoke all on function private.execution_attempt_input_artifacts_match_v1(uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,jsonb)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.execution_attempt_input_artifacts_match_v1(uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,jsonb)
  to noitra_rpc_owner;

reset role;
commit;
