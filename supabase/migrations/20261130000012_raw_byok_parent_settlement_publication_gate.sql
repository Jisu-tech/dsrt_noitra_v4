-- Complete the single-node Raw BYOK path only when attempt and parent
-- reservations settle in the same transaction as candidate publication.
begin;

grant select, update on public.runs, public.run_lanes, public.jobs to noitra_rpc_owner;
grant select on public.route_bindings, public.route_binding_invalidation_events,
  private.execution_node_jobs, private.execution_attempts to noitra_rpc_owner;
-- noitra_rpc_owner owns both required functions and already has EXECUTE.
set local role noitra_rpc_owner;

create or replace function private.publish_work_byok_raw_answer(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_lease_fence bigint,p_attempt_id uuid,p_content text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_binding public.route_bindings%rowtype;
  v_payload jsonb;
  v_payload_digest text;
  v_content_digest text;
  v_existing public.lane_results%rowtype;
  v_job_found boolean;
  v_existing_found boolean;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence<1 or p_attempt_id is null or p_content is null
     or octet_length(convert_to(p_content,'UTF8')) not between 1 and 2097152 then
    raise exception 'RAW_ANSWER_PUBLICATION_INPUT_INVALID' using errcode='P0001';
  end if;

  -- Read the immutable lane scope, then lock run -> lane -> execution job ->
  -- attempt, matching cancellation and the parent-settlement lock order.
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id;
  if not found then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
  select * into v_run from public.runs r
   where r.workspace_id=p_workspace_id and r.id=v_job.run_id for update;
  if not found then raise exception 'RAW_ANSWER_RUN_NOT_FOUND' using errcode='P0001'; end if;
  select * into v_lane from public.run_lanes l
   where l.workspace_id=p_workspace_id and l.run_id=v_job.run_id and l.id=v_job.lane_id for update;
  if not found then raise exception 'RAW_ANSWER_LANE_NOT_FOUND' using errcode='P0001'; end if;
  v_content_digest:=encode(extensions.digest(convert_to(p_content,'UTF8'),'sha256'),'hex');
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  v_job_found := found;
  select * into v_existing from public.lane_results lr
   where lr.workspace_id=p_workspace_id and lr.run_id=v_run.id and lr.lane_id=v_lane.id;
  v_existing_found := found;
  if v_existing_found then
    if v_run.kind='work' and v_run.manifest->>'profile'='live'
       and v_run.manifest->>'billingMode'='provider_direct_byok'
       and v_lane.kind='raw' and v_lane.status='succeeded'
       and v_job.state='succeeded' and v_job.execution_kind='model'
       and v_existing.execution_profile='live' and v_existing.payload->>'kind'='byok_raw_answer'
       and v_existing.payload->>'contentSha256'=v_content_digest
       and exists (select 1 from private.execution_attempts a
         join private.execution_attempt_resource_settlements s on s.workspace_id=a.workspace_id
           and s.attempt_id=a.attempt_id and s.execution_job_id=p_execution_job_id
           and s.worker_id=p_worker and s.lease_fence=p_lease_fence
         where a.workspace_id=p_workspace_id and a.attempt_id=p_attempt_id
           and a.worker_id=p_worker and a.lease_fence=p_lease_fence
           and a.dispatch_state='finished' and a.content_state='candidate_ready'
           and a.settlement_state in ('settled','adjusted')
           and a.candidate_manifest->>'digest'=v_existing.payload->>'candidateManifestDigest'
           and s.settlement_digest=s.receipt->>'settlementDigest')
       and exists (select 1 from private.execution_lane_reservation_settlements s
         where s.workspace_id=p_workspace_id and s.run_id=v_run.id and s.lane_id=v_lane.id
           and s.settlement_digest=s.receipt->>'settlementDigest') then
      return jsonb_build_object('schemaVersion',1,'state','published','replayed',true,
        'runId',v_run.id,'laneId',v_lane.id,'contentSha256',v_content_digest);
    end if;
    raise exception 'RAW_ANSWER_PUBLICATION_CONFLICT' using errcode='P0001';
  end if;
  if not v_job_found or v_job.run_id<>v_run.id or v_job.lane_id<>v_lane.id
     or v_job.state<>'leased' or v_job.execution_kind<>'model'
     or v_job.lease_owner<>p_worker or v_job.fence<>p_lease_fence
     or v_job.lease_until<=clock_timestamp() or cardinality(v_job.depends_on)<>0 then
    raise exception 'LEASE_LOST' using errcode='P0001';
  end if;
  select * into v_binding from public.route_bindings b where b.workspace_id=p_workspace_id
    and b.route_binding_id=v_job.route_binding_id and b.run_id=v_job.run_id and b.lane_id=v_job.lane_id
    and b.stage_generation=v_job.stage_generation for share;
  select * into v_attempt from private.execution_attempts a where a.workspace_id=p_workspace_id
    and a.attempt_id=p_attempt_id and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
    and a.route_binding_id=v_job.route_binding_id and a.stage_generation=v_job.stage_generation
    and a.node_id=v_job.node_id for share;
  if not found or v_run.status not in ('queued','running') or v_run.kind<>'work'
     or v_run.manifest->>'profile'<>'live' or v_run.manifest->>'billingMode'<>'provider_direct_byok'
     or v_lane.status<>'running' or v_lane.kind<>'raw'
     or v_attempt.dispatch_state<>'finished' or v_attempt.content_state<>'candidate_ready'
     or v_attempt.settlement_state not in ('settled','adjusted') or v_attempt.provider_identity_drift is distinct from false
     or v_attempt.candidate_manifest->'body'->>'declaredMediaType'<>'text/plain'
     or v_attempt.candidate_manifest->'body'->'schemaValidation' is distinct from 'null'::jsonb
     or octet_length(convert_to(p_content,'UTF8'))<>(v_attempt.candidate_manifest->'body'->>'byteLength')::integer
     or encode(extensions.digest(convert_to(p_content,'UTF8'),'sha256'),'hex')
        is distinct from v_attempt.candidate_manifest->'body'->>'contentSha256'
     or v_binding.binding_digest is distinct from v_attempt.route_binding_digest
     or v_attempt.worker_id<>p_worker or v_attempt.lease_fence<>p_lease_fence
     or v_attempt.attempt_ordinal<>(select max(latest.attempt_ordinal) from private.execution_attempts latest
       where latest.workspace_id=v_attempt.workspace_id and latest.route_binding_id=v_attempt.route_binding_id
         and latest.run_id=v_attempt.run_id and latest.lane_id=v_attempt.lane_id
         and latest.stage_generation=v_attempt.stage_generation and latest.node_id=v_attempt.node_id)
     or not exists (select 1 from private.execution_attempt_resource_settlements s
       where s.workspace_id=p_workspace_id and s.attempt_id=p_attempt_id
         and s.execution_job_id=p_execution_job_id and s.worker_id=p_worker
         and s.lease_fence=p_lease_fence and s.route_binding_id=v_binding.route_binding_id
         and s.request_proof_digest=v_attempt.request_proof_digest
         and s.settlement_digest=s.receipt->>'settlementDigest')
     or exists (select 1 from public.route_binding_invalidation_events invalidation
       where invalidation.workspace_id=p_workspace_id and invalidation.route_binding_id=v_binding.route_binding_id
         and invalidation.run_id=v_run.id and invalidation.lane_id=v_lane.id
         and invalidation.stage_generation=v_binding.stage_generation) then
    raise exception 'RAW_ANSWER_CANDIDATE_UNAVAILABLE' using errcode='23514';
  end if;

  v_payload:=jsonb_build_object('schemaVersion',1,'kind','byok_raw_answer','content',p_content,
    'contentSha256',v_content_digest,'candidateManifestDigest',v_attempt.candidate_manifest->>'digest',
    'routeBindingDigest',v_binding.binding_digest,
    'providerId',v_attempt.request_proof_body->>'providerId',
    'requestedModelId',v_attempt.request_proof_body->>'requestedModelId',
    'assurance','provider_response_not_amplified');
  v_payload_digest:=encode(extensions.digest(convert_to(v_payload::text,'UTF8'),'sha256'),'hex');
  insert into public.lane_results(workspace_id,run_id,lane_id,execution_profile,payload,payload_digest)
    values(p_workspace_id,v_run.id,v_lane.id,'live',v_payload,v_payload_digest);

  perform private.complete_execution_node_job(p_worker,p_workspace_id,p_execution_job_id,p_lease_fence);
  update public.jobs set state='completed'
   where workspace_id=p_workspace_id and run_id=v_run.id and lane_id=v_lane.id
     and state='ready' and gate_state='execution';
  if not found then raise exception 'RAW_ANSWER_EXECUTION_STAGE_CONFLICT' using errcode='P0001'; end if;
  update public.run_lanes set status='succeeded'
   where workspace_id=p_workspace_id and run_id=v_run.id and id=v_lane.id and status='running';
  if not found then raise exception 'RAW_ANSWER_LANE_STATE_CONFLICT' using errcode='P0001'; end if;

  if not exists (select 1 from private.execution_lane_reservation_settlements s
    where s.workspace_id=p_workspace_id and s.run_id=v_run.id and s.lane_id=v_lane.id
      and s.receipt->>'status'='settled'
      and s.settlement_digest=s.receipt->>'settlementDigest') then
    raise exception 'RAW_ANSWER_PARENT_SETTLEMENT_RECEIPT_INVALID' using errcode='23514';
  end if;

  update public.runs set status_version=status_version+1,updated_at=clock_timestamp()
   where workspace_id=p_workspace_id and id=v_run.id and status in ('queued','running');
  return jsonb_build_object('schemaVersion',1,'state','published','replayed',false,
    'runId',v_run.id,'laneId',v_lane.id,'contentSha256',v_content_digest);
end
$$;

alter function private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)
  owner to noitra_rpc_owner;
revoke all on function private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)
  to noitra_worker;
reset role;
commit;
