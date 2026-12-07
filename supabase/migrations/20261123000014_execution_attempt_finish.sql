-- Persist the terminal dispatch/content state and, when present, the exact
-- digest-bound candidate manifest. Storage bytes must already be privately
-- staged and independently verified by the worker; this RPC commits metadata.

begin;

set local role noitra_rpc_owner;

alter table private.execution_attempts add column provider_identity_drift boolean;
grant select, update on private.execution_attempts to noitra_rpc_owner;
grant select on private.execution_send_permits, private.execution_node_jobs to noitra_rpc_owner;
grant select, insert on private.execution_attempt_events to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.jobs, public.workspaces,
  public.memberships, public.route_binding_invalidation_events to noitra_rpc_owner;

create function private.finish_execution_attempt(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_status jsonb,
  p_outcome text,
  p_candidate_manifest jsonb,
  p_canonical_candidate_body bytea,
  p_identity_drift boolean,
  p_reason_code text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_now timestamptz;
  v_event_seq integer;
  v_candidate_ref uuid;
  v_candidate_digest text;
  v_finished_at timestamptz;
  v_replayed boolean := false;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_status is null or jsonb_typeof(p_status) is distinct from 'object'
     or p_status ?& array['schemaVersion','attemptId','dispatch','content','settlement'] is not true
     or p_status - array['schemaVersion','attemptId','dispatch','content','settlement']::text[] <> '{}'::jsonb
     or p_status->>'schemaVersion' <> '1' or p_status->>'attemptId' <> p_attempt_id::text
     or p_status->>'dispatch' is null or p_status->>'content' is null or p_status->>'settlement' is null
     or p_status->>'dispatch' not in ('known_not_sent','unknown','finished')
     or p_status->>'content' not in ('none','buffering','candidate_ready','truncated','refused','invalid','withheld')
     or p_status->>'settlement' not in ('reserved','estimated','pending','settled','adjusted')
     or p_outcome is null or p_outcome not in ('finished','known_not_sent','unknown')
     or (p_reason_code is not null and p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$') then
    raise exception 'INVALID_EXECUTION_ATTEMPT_FINISH' using errcode = 'P0001';
  end if;

  if (p_outcome = 'finished' and p_status->>'dispatch' <> 'finished')
     or (p_outcome = 'known_not_sent' and p_status->>'dispatch' <> 'known_not_sent')
     or (p_outcome = 'unknown' and p_status->>'dispatch' <> 'unknown')
     or ((p_status->>'content' = 'candidate_ready')
       <> (p_candidate_manifest is not null and p_canonical_candidate_body is not null))
     or (p_candidate_manifest is not null and (p_outcome <> 'finished' or p_status->>'dispatch' <> 'finished'))
     or (p_status->>'content' = 'candidate_ready' and p_reason_code is not null)
     or (p_candidate_manifest is null and p_reason_code is null) then
    raise exception 'EXECUTION_ATTEMPT_FINISH_STATE_MISMATCH' using errcode = '23514';
  end if;

  select * into v_job
    from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id
   for update;
  if not found or v_job.execution_kind <> 'model'
     or v_job.route_binding_id is null then
    raise exception 'EXECUTION_NODE_JOB_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select * into v_attempt
    from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
   for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence then
    raise exception 'EXECUTION_ATTEMPT_SCOPE_MISMATCH' using errcode = 'P0001';
  end if;

  v_candidate_ref := case when p_candidate_manifest is null then null
    else (p_candidate_manifest#>>'{body,objectRef}')::uuid end;
  v_candidate_digest := case when p_candidate_manifest is null then null
    else p_candidate_manifest#>>'{body,contentSha256}' end;

  -- A lost acknowledgement may be retried only when every persisted field is
  -- byte-for-byte/equality identical to the already committed terminal record.
  if v_attempt.dispatch_state in ('known_not_sent','definitive_rejected','unknown','finished') then
    if v_attempt.dispatch_state = p_status->>'dispatch'
       and v_attempt.content_state = p_status->>'content'
       and v_attempt.settlement_state = p_status->>'settlement'
       and v_attempt.reason_code is not distinct from p_reason_code
       and v_attempt.provider_identity_drift is not distinct from p_identity_drift
       and v_attempt.candidate_manifest is not distinct from p_candidate_manifest
       and v_attempt.canonical_candidate_body is not distinct from p_canonical_candidate_body
       and v_attempt.candidate_object_ref is not distinct from v_candidate_ref
       and v_attempt.candidate_digest is not distinct from v_candidate_digest then
      v_replayed := true;
      v_finished_at := v_attempt.finished_at;
      v_candidate_digest := v_attempt.candidate_digest;
    else
      raise exception 'EXECUTION_ATTEMPT_ALREADY_FINALIZED' using errcode = '23514';
    end if;
  else
    if v_job.state <> 'leased' or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
       or v_job.lease_until <= clock_timestamp()
       or v_attempt.dispatch_state not in ('send_permitted','acceptance_observed')
       or v_attempt.settlement_state <> p_status->>'settlement'
       or v_attempt.deadline_at <= clock_timestamp()
       or not exists (
         select 1 from private.execution_send_permits p
          where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id
            and p.worker_id = p_worker and p.lease_fence = p_lease_fence
            and p.request_proof_digest = v_attempt.request_proof_digest
            and p.state = 'consumed'
       )
       or not exists (
         select 1 from public.runs r
         join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
         join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
         join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
         join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
          where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
            and l.id = v_job.lane_id and l.status in ('queued','running')
            and q.state = 'ready' and q.gate_state = 'execution'
       )
       or exists (
         select 1 from public.route_binding_invalidation_events x
          where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
            and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
            and x.stage_generation = v_job.stage_generation
       ) then
      raise exception 'EXECUTION_ATTEMPT_FINISH_AUTHORITY_REVOKED' using errcode = 'P0001';
    end if;

    if p_status->>'content' = 'candidate_ready' then
      if jsonb_typeof(p_candidate_manifest) is distinct from 'object'
         or p_candidate_manifest ?& array['schemaVersion','body','digest'] is not true
         or p_candidate_manifest - array['schemaVersion','body','digest']::text[] <> '{}'::jsonb
         or p_candidate_manifest->>'schemaVersion' <> '1'
         or jsonb_typeof(p_candidate_manifest->'body') is distinct from 'object'
         or octet_length(p_canonical_candidate_body) not between 1 and 16384
         or convert_from(p_canonical_candidate_body,'UTF8')::jsonb is distinct from p_candidate_manifest->'body'
         or encode(extensions.digest(p_canonical_candidate_body,'sha256'),'hex') <> p_candidate_manifest->>'digest'
         or p_candidate_manifest#>>'{body,schemaVersion}' <> '1'
         or p_candidate_manifest#>>'{body,objectRef}' is null
         or p_candidate_manifest#>>'{body,workspaceId}' <> p_workspace_id::text
         or p_candidate_manifest#>>'{body,runId}' <> v_attempt.run_id::text
         or p_candidate_manifest#>>'{body,laneId}' <> v_attempt.lane_id::text
         or p_candidate_manifest#>>'{body,attemptId}' <> p_attempt_id::text
         or p_candidate_manifest#>>'{body,nodeId}' <> v_attempt.node_id
         or p_candidate_manifest#>>'{body,bindingGeneration}' <> v_attempt.stage_generation::text
         or p_candidate_manifest#>>'{body,requestProofDigest}' <> v_attempt.request_proof_digest
         or p_candidate_manifest#>>'{body,finish}' <> 'complete'
         or p_candidate_manifest#>>'{body,contentSha256}' !~ '^[0-9a-f]{64}$'
         or p_candidate_manifest#>>'{body,declaredMediaType}' not in ('text/plain','application/json')
         or (case when p_candidate_manifest#>>'{body,byteLength}' ~ '^[1-9][0-9]{0,6}$'
           then (p_candidate_manifest#>>'{body,byteLength}')::integer not between 1 and 2097152 else true end)
         or p_candidate_manifest#>'{body,observedModels}' is null
         or jsonb_typeof(p_candidate_manifest#>'{body,observedModels}') <> 'array'
         or jsonb_array_length(p_candidate_manifest#>'{body,observedModels}') > 2
         or ((v_attempt.request_proof_body->>'outputSchemaDigest' is null)
           <> (p_candidate_manifest#>'{body,schemaValidation}' = 'null'::jsonb))
         or (v_attempt.request_proof_body->>'outputSchemaDigest' is not null and (
           p_candidate_manifest#>>'{body,schemaValidation,schemaDigest}' is distinct from v_attempt.request_proof_body->>'outputSchemaDigest'
           or p_candidate_manifest#>>'{body,schemaValidation,validatorRevision}' is distinct from v_attempt.request_proof_body->>'outputSchemaValidatorRevision'
           or p_candidate_manifest#>>'{body,schemaValidation,validatedContentSha256}' is distinct from p_candidate_manifest#>>'{body,contentSha256}'
           or p_candidate_manifest#>>'{body,schemaValidation,verdict}' is distinct from 'pass'
         )) then
        raise exception 'EXECUTION_CANDIDATE_MANIFEST_INVALID' using errcode = '23514';
      end if;
    elsif p_candidate_manifest is not null or p_canonical_candidate_body is not null then
      raise exception 'EXECUTION_CANDIDATE_UNEXPECTED' using errcode = '23514';
    end if;

    v_now := clock_timestamp();
    update private.execution_attempts a set
      dispatch_state = p_status->>'dispatch',
      content_state = p_status->>'content',
      reason_code = p_reason_code,
      candidate_manifest = p_candidate_manifest,
      canonical_candidate_body = p_canonical_candidate_body,
      candidate_object_ref = v_candidate_ref,
      candidate_digest = v_candidate_digest,
      provider_identity_drift = p_identity_drift,
      updated_at = v_now,
      finished_at = v_now
     where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id;
    if not found then raise exception 'EXECUTION_ATTEMPT_UNAVAILABLE' using errcode = 'P0001'; end if;

    select coalesce(max(e.event_seq),0) + 1 into v_event_seq
      from private.execution_attempt_events e
     where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
    if p_candidate_manifest is not null then
      insert into private.execution_attempt_events(
        workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
      ) values (p_workspace_id,p_attempt_id,v_event_seq,'candidate_staged',p_status->>'dispatch',p_status->>'content',p_status->>'settlement');
      v_event_seq := v_event_seq + 1;
    end if;
    insert into private.execution_attempt_events(
      workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state,reason_code
    ) values (
      p_workspace_id,p_attempt_id,v_event_seq,
      case when p_outcome = 'finished' then 'finished' else p_outcome end,
      p_status->>'dispatch',p_status->>'content',p_status->>'settlement',p_reason_code
    );
    v_finished_at := v_now;
  end if;

  return jsonb_build_object(
    'schemaVersion',1,'attemptId',p_attempt_id,'dispatch',p_status->>'dispatch',
    'content',p_status->>'content','settlement',p_status->>'settlement',
    'candidateDigest',v_candidate_digest,
    'identityDrift',p_identity_drift,
    'finishedAtUtc',to_char(v_finished_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'replayed',v_replayed
  );
  end;
$$;

alter function private.finish_execution_attempt(uuid,uuid,uuid,bigint,uuid,jsonb,text,jsonb,bytea,boolean,text)
  owner to noitra_rpc_owner;
revoke all on function private.finish_execution_attempt(uuid,uuid,uuid,bigint,uuid,jsonb,text,jsonb,bytea,boolean,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.finish_execution_attempt(uuid,uuid,uuid,bigint,uuid,jsonb,text,jsonb,bytea,boolean,text)
  to noitra_worker;

reset role;

commit;
