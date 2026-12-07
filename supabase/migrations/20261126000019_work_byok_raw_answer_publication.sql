-- Publish only the exact completed Work/raw BYOK candidate to its own lane.
-- This does not release the Noitra answer or terminalize the two-lane run.
begin;

grant select on public.runs, public.run_lanes, public.jobs, public.quotes,
  public.route_bindings, public.route_bound_nodes, public.route_decisions,
  public.route_binding_invalidation_events, public.workspaces, public.memberships
  to noitra_rpc_owner;
grant select, update on public.runs, public.run_lanes, public.jobs to noitra_rpc_owner;
grant select, insert on public.lane_results, public.run_events to noitra_rpc_owner;
grant select on private.execution_attempts, private.execution_node_jobs to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.read_byok_route_authority_source(uuid,uuid,uuid,text)
  to noitra_rpc_owner;
grant execute on function private.complete_execution_node_job(uuid,uuid,uuid,bigint)
  to noitra_rpc_owner;
reset role;
set local role noitra_rpc_owner;

create or replace function private.validate_evaluated_lane_result_publication()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.execution_profile <> 'live' then return new; end if;

  if new.payload->>'kind' = 'byok_raw_answer' then
    if new.payload - array[
        'schemaVersion','kind','content','contentSha256','candidateManifestDigest',
        'routeBindingDigest','providerId','requestedModelId','assurance'
      ]::text[] <> '{}'::jsonb
       or not (new.payload ?& array[
        'schemaVersion','kind','content','contentSha256','candidateManifestDigest',
        'routeBindingDigest','providerId','requestedModelId','assurance'
      ])
       or new.payload->>'schemaVersion' <> '1'
       or new.payload->>'assurance' <> 'provider_response_not_amplified'
       or jsonb_typeof(new.payload->'content') <> 'string'
       or octet_length(convert_to(new.payload->>'content','UTF8')) not between 1 and 2097152
       or encode(extensions.digest(convert_to(new.payload->>'content','UTF8'),'sha256'),'hex')
          <> new.payload->>'contentSha256'
       or new.payload->>'candidateManifestDigest' !~ '^[0-9a-f]{64}$'
       or new.payload->>'routeBindingDigest' !~ '^[0-9a-f]{64}$'
       or new.payload->>'providerId' !~ '^[0-9a-f-]{36}$'
       or length(new.payload->>'requestedModelId') not between 1 and 512
       or new.payload_digest <> encode(extensions.digest(convert_to(new.payload::text,'UTF8'),'sha256'),'hex')
       or not exists (
         select 1 from public.runs run
         join public.run_lanes lane on lane.workspace_id=run.workspace_id and lane.run_id=run.id
         join public.quotes quote on quote.workspace_id=run.workspace_id and quote.consumed_run_id=run.id
           and quote.user_id=run.user_id
         join public.route_bindings binding on binding.workspace_id=run.workspace_id
           and binding.run_id=run.id and binding.lane_id=lane.id
         join public.route_decisions decision on decision.workspace_id=binding.workspace_id
           and decision.route_decision_id=binding.route_decision_id
           and decision.run_id=binding.run_id and decision.lane_id=binding.lane_id
           and decision.stage_generation=binding.stage_generation
         join public.route_bound_nodes node on node.workspace_id=binding.workspace_id
           and node.route_binding_id=binding.route_binding_id and node.run_id=binding.run_id
           and node.lane_id=binding.lane_id and node.stage_generation=binding.stage_generation
         join private.execution_attempts attempt on attempt.workspace_id=run.workspace_id
           and attempt.run_id=run.id and attempt.lane_id=lane.id and attempt.route_binding_id=binding.route_binding_id
           and attempt.stage_generation=binding.stage_generation and attempt.node_id=node.node_id
         where run.workspace_id=new.workspace_id and run.id=new.run_id
           and lane.id=new.lane_id and lane.kind='raw' and lane.status='running'
           and run.kind='work' and run.status in ('queued','running')
           and run.manifest->>'profile'='live'
           and run.manifest->>'billingMode'='provider_direct_byok'
           and node.execution_kind='model'
           and node.bound_node->>'credentialSourceKind'='byok_entitlement'
           and node.bound_node->>'grantRef'=quote.pins#>>'{routeAdmissionPins,workRouteSelection,bindingId}'
           and quote.pins#>>'{routeAdmissionPins,workRouteSelection,kind}'='byok_model'
           and quote.pins#>>'{routeAdmissionPins,workRouteSelection,requestedModelId}'
             = new.payload->>'requestedModelId'
           and binding.binding_digest=new.payload->>'routeBindingDigest'
           and binding.binding_body->>'mode'='work' and binding.binding_body->>'lane'='raw'
           and binding.binding_body->>'selectionBasis'='pinned_baseline'
           and binding.binding_body->>'baselineContractDigest'=decision.baseline_contract_digest
           and decision.decision_kind='baseline' and decision.mode='work' and decision.lane_kind='raw'
           and decision.status in ('selected','selected_approximate')
           and decision.baseline_contract_digest=decision.decision_input#>>'{baselineContract,digest}'
           and attempt.dispatch_state='finished' and attempt.content_state='candidate_ready'
           and attempt.settlement_state in ('settled','adjusted')
           and attempt.provider_identity_drift is false
           and attempt.request_proof_body->>'routeBindingDigest'=binding.binding_digest
           and attempt.request_proof_body->>'credentialSourceKind'='byok_entitlement'
           and attempt.request_proof_body->>'providerId'=new.payload->>'providerId'
           and attempt.request_proof_body->>'requestedModelId'=new.payload->>'requestedModelId'
           and attempt.request_proof_body->>'outputSchemaDigest' is null
           and attempt.candidate_manifest->>'digest'=new.payload->>'candidateManifestDigest'
           and attempt.candidate_manifest->'body'->>'contentSha256'=new.payload->>'contentSha256'
           and attempt.candidate_manifest->'body'->>'declaredMediaType'='text/plain'
           and attempt.candidate_manifest->'body'->>'finish'='complete'
           and attempt.candidate_manifest->'body'->'schemaValidation'='null'::jsonb
           and attempt.candidate_manifest->'body'->>'byteLength'
             = octet_length(convert_to(new.payload->>'content','UTF8'))::text
           and attempt.attempt_ordinal=(select max(latest.attempt_ordinal)
             from private.execution_attempts latest where latest.workspace_id=attempt.workspace_id
               and latest.route_binding_id=attempt.route_binding_id and latest.run_id=attempt.run_id
               and latest.lane_id=attempt.lane_id and latest.stage_generation=attempt.stage_generation
               and latest.node_id=attempt.node_id)
           and private.read_byok_route_authority_source(run.user_id,run.workspace_id,
             node.bound_node->>'grantRef',node.bound_node->>'operation') is not null
           and not exists (select 1 from public.route_binding_invalidation_events invalidation
             where invalidation.workspace_id=binding.workspace_id
               and invalidation.route_binding_id=binding.route_binding_id
               and invalidation.run_id=binding.run_id and invalidation.lane_id=binding.lane_id
               and invalidation.stage_generation=binding.stage_generation)
       ) then
      raise exception 'LIVE_RAW_ANSWER_WITHOUT_CURRENT_BYOK_CANDIDATE' using errcode='23514';
    end if;
    return new;
  end if;

  if new.payload - array[
      'schemaVersion','kind','content','contentSha256','candidateManifestDigest',
      'evaluationDigest','releaseReportDigest'
    ]::text[] <> '{}'::jsonb
     or not (new.payload ?& array[
      'schemaVersion','kind','content','contentSha256','candidateManifestDigest',
      'evaluationDigest','releaseReportDigest'
    ])
     or new.payload->>'schemaVersion' <> '1'
     or new.payload->>'kind' <> 'evaluated_answer'
     or jsonb_typeof(new.payload->'content') <> 'string'
     or encode(extensions.digest(convert_to(new.payload->>'content','UTF8'),'sha256'),'hex')
        <> (new.payload->>'contentSha256')
     or not exists (
       select 1 from private.evaluation_release_reports r
       join private.evaluation_assessment_records e on e.workspace_id=r.workspace_id
         and e.evaluation_id=r.evaluation_id
       join private.execution_attempts a on a.workspace_id=r.workspace_id
         and a.attempt_id=r.candidate_attempt_id
       where r.workspace_id=new.workspace_id and r.run_id=new.run_id and r.lane_id=new.lane_id
         and r.report_digest=(new.payload->>'releaseReportDigest')
         and r.candidate_digest=(new.payload->>'contentSha256')
         and r.candidate_digest=a.candidate_digest
         and r.evaluation_id=e.evaluation_id and e.result_digest=(new.payload->>'evaluationDigest')
         and a.candidate_manifest->>'digest'=(new.payload->>'candidateManifestDigest')
         and a.candidate_manifest->'body'->>'contentSha256'=(new.payload->>'contentSha256')
         and r.report_body->>'recommendation'='eligible'
     ) then
    raise exception 'LIVE_LANE_RESULT_WITHOUT_RELEASE_EVIDENCE' using errcode = '23514';
  end if;
  return new;
end
$$;
alter function private.validate_evaluated_lane_result_publication() owner to noitra_rpc_owner;

create function private.publish_work_byok_raw_answer(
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
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence<1 or p_attempt_id is null or p_content is null
     or octet_length(convert_to(p_content,'UTF8')) not between 1 and 2097152 then
    raise exception 'RAW_ANSWER_PUBLICATION_INPUT_INVALID' using errcode='P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state<>'leased' or v_job.execution_kind<>'model'
     or v_job.lease_owner<>p_worker or v_job.fence<>p_lease_fence
     or v_job.lease_until<=clock_timestamp() or cardinality(v_job.depends_on)<>0 then
    raise exception 'LEASE_LOST' using errcode='P0001';
  end if;
  select * into v_run from public.runs r where r.workspace_id=p_workspace_id and r.id=v_job.run_id for update;
  select * into v_lane from public.run_lanes l where l.workspace_id=p_workspace_id
    and l.run_id=v_job.run_id and l.id=v_job.lane_id for update;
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
     or exists (select 1 from public.route_binding_invalidation_events invalidation
       where invalidation.workspace_id=p_workspace_id and invalidation.route_binding_id=v_binding.route_binding_id
         and invalidation.run_id=v_run.id and invalidation.lane_id=v_lane.id
         and invalidation.stage_generation=v_binding.stage_generation) then
    raise exception 'RAW_ANSWER_CANDIDATE_UNAVAILABLE' using errcode='23514';
  end if;
  select * into v_existing from public.lane_results lr
   where lr.workspace_id=p_workspace_id and lr.run_id=v_run.id and lr.lane_id=v_lane.id;
  v_content_digest:=encode(extensions.digest(convert_to(p_content,'UTF8'),'sha256'),'hex');
  if found then
    if v_existing.execution_profile='live' and v_existing.payload->>'kind'='byok_raw_answer'
       and v_existing.payload->>'contentSha256'=v_content_digest
       and v_existing.payload->>'candidateManifestDigest'=v_attempt.candidate_manifest->>'digest' then
      return jsonb_build_object('schemaVersion',1,'state','published','replayed',true,
        'runId',v_run.id,'laneId',v_lane.id,'contentSha256',v_content_digest);
    end if;
    raise exception 'RAW_ANSWER_PUBLICATION_CONFLICT' using errcode='P0001';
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
