-- Authenticated, lease-fenced serving evaluation work for the dedicated verifier.
begin;

grant select, insert, update on private.evaluation_assessment_records,
  private.execution_attempts to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.evaluation_verifier_jobs (
  job_id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  attempt_id uuid not null,
  evaluation_id uuid not null,
  candidate_manifest_digest text not null check (candidate_manifest_digest ~ '^[0-9a-f]{64}$'),
  state text not null default 'queued' check (state in ('queued','leased','completed','failed')),
  attempt_count integer not null default 0 check (attempt_count between 0 and 100),
  lease_owner text,
  lease_fence bigint not null default 0 check (lease_fence >= 0),
  lease_until timestamptz,
  authorization_id uuid,
  authorization_assessment_input_digest text,
  authorization_candidate_bytes_digest text,
  authorization_policy_digest text,
  authorized_at timestamptz,
  completed_evaluation_id uuid,
  completed_result_digest text,
  persisted_ack jsonb,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  unique (workspace_id, attempt_id, evaluation_id),
  foreign key (workspace_id, attempt_id) references private.execution_attempts(workspace_id, attempt_id) on delete restrict,
  foreign key (workspace_id, evaluation_id) references private.evaluation_assessment_records(workspace_id, evaluation_id) on delete restrict,
  check ((state = 'leased') = (lease_owner is not null)
    and (lease_owner is null) = (lease_until is null)),
  check ((authorization_id is null) = (authorization_assessment_input_digest is null)
    and (authorization_id is null) = (authorization_candidate_bytes_digest is null)
    and (authorization_id is null) = (authorization_policy_digest is null)
    and (authorization_id is null) = (authorized_at is null)),
  check ((state = 'completed') = (completed_at is not null)
    and (completed_at is null) = (completed_evaluation_id is null)
    and (completed_at is null) = (completed_result_digest is null)
    and (completed_at is null) = (persisted_ack is null))
);
create index evaluation_verifier_jobs_claim on private.evaluation_verifier_jobs(state, lease_until, created_at, job_id);
alter table private.evaluation_verifier_jobs enable row level security;
revoke all on private.evaluation_verifier_jobs from public, anon, authenticated, noitra_web, noitra_worker, noitra_verifier;
grant select, insert, update on private.evaluation_verifier_jobs to noitra_rpc_owner;

create function private.request_evaluation_verifier_job_v1(
  p_workspace_id uuid, p_attempt_id uuid, p_evaluation_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_source jsonb;
  v_manifest_digest text;
  v_job private.evaluation_verifier_jobs%rowtype;
  v_inserted integer;
begin
  if not pg_catalog.pg_has_role(session_user, 'noitra_worker', 'member')
     or pg_catalog.pg_has_role(session_user, 'noitra_verifier', 'member')
     or p_workspace_id is null or p_attempt_id is null or p_evaluation_id is null then
    raise exception 'EVALUATION_VERIFIER_JOB_REQUEST_DENIED' using errcode = '42501';
  end if;
  v_source := private.read_evaluation_deliverable_sources_v1(p_workspace_id,p_attempt_id,p_evaluation_id);
  v_manifest_digest := v_source#>>'{candidateManifest,digest}';
  if v_manifest_digest is null or v_manifest_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'EVALUATION_VERIFIER_JOB_SOURCE_INVALID' using errcode = '23514';
  end if;
  insert into private.evaluation_verifier_jobs(workspace_id,attempt_id,evaluation_id,candidate_manifest_digest)
  values (p_workspace_id,p_attempt_id,p_evaluation_id,v_manifest_digest)
  on conflict (workspace_id,attempt_id,evaluation_id) do nothing
  returning * into v_job;
  get diagnostics v_inserted = row_count;
  if not found then
    select * into v_job from private.evaluation_verifier_jobs j
     where j.workspace_id=p_workspace_id and j.attempt_id=p_attempt_id and j.evaluation_id=p_evaluation_id for share;
    if not found or v_job.candidate_manifest_digest is distinct from v_manifest_digest then
      raise exception 'EVALUATION_VERIFIER_JOB_IDEMPOTENCY_CONFLICT' using errcode = '23514';
    end if;
  end if;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'workspaceId',v_job.workspace_id,
    'attemptId',v_job.attempt_id,'evaluationId',v_job.evaluation_id,
    'candidateManifestDigest',v_job.candidate_manifest_digest,'state',v_job.state,'replayed',v_inserted=0);
end
$$;

create function private.claim_evaluation_verifier_job_v1(p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user, 'noitra_verifier', 'member')
     or pg_catalog.pg_has_role(session_user, 'noitra_worker', 'member')
     or pg_catalog.pg_has_role(session_user, 'noitra_web', 'member')
     or p_lease_seconds is null or p_lease_seconds not between 15 and 300 then
    raise exception 'EVALUATION_VERIFIER_JOB_CLAIM_DENIED' using errcode = '42501';
  end if;
  update private.evaluation_verifier_jobs j set state='failed',lease_owner=null,lease_until=null,updated_at=v_now
   where j.state='leased' and j.lease_until <= v_now and j.attempt_count >= 100;
  select * into v_job from private.evaluation_verifier_jobs j
   where j.attempt_count < 100 and (j.state='queued' or (j.state='leased' and j.lease_until <= v_now))
   order by j.created_at,j.job_id for update skip locked limit 1;
  if not found then return null; end if;
  update private.evaluation_verifier_jobs j set state='leased',lease_owner=session_user::text,
    lease_fence=j.lease_fence+1,lease_until=v_now+make_interval(secs=>p_lease_seconds),
    attempt_count=j.attempt_count+1,authorization_id=null,authorization_assessment_input_digest=null,
    authorization_candidate_bytes_digest=null,authorization_policy_digest=null,authorized_at=null,
    updated_at=v_now
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'workspaceId',v_job.workspace_id,
    'attemptId',v_job.attempt_id,'evaluationId',v_job.evaluation_id,
    'candidateManifestDigest',v_job.candidate_manifest_digest,'leaseOwner',v_job.lease_owner,
    'leaseFence',v_job.lease_fence::text,'leaseUntilUtc',v_job.lease_until);
end
$$;

create function private.renew_evaluation_verifier_job_v1(
  p_job_id uuid,p_lease_fence bigint,p_lease_seconds integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence < 1
     or p_lease_seconds is null or p_lease_seconds not between 15 and 300 then
    raise exception 'EVALUATION_VERIFIER_JOB_RENEW_DENIED' using errcode = '42501';
  end if;
  update private.evaluation_verifier_jobs j set lease_until=v_now+make_interval(secs=>p_lease_seconds),updated_at=v_now
   where j.job_id=p_job_id and j.state='leased' and j.lease_owner=session_user::text
     and j.lease_fence=p_lease_fence and j.lease_until>v_now returning * into v_job;
  if not found then raise exception 'EVALUATION_VERIFIER_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'leaseFence',v_job.lease_fence::text,
    'leaseUntilUtc',v_job.lease_until);
end
$$;

create function private.authorize_evaluation_verifier_assessment_v1(
  p_job_id uuid,p_lease_fence bigint,p_assessment_input_digest text,
  p_candidate_bytes_digest text,p_policy_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.evaluation_verifier_jobs%rowtype;
  v_source jsonb;
  v_policy jsonb;
  v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence < 1
     or p_assessment_input_digest is null or p_assessment_input_digest !~ '^[0-9a-f]{64}$'
     or p_candidate_bytes_digest is null or p_candidate_bytes_digest !~ '^[0-9a-f]{64}$'
     or p_policy_digest is null or p_policy_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'EVALUATION_VERIFIER_ASSESSMENT_AUTHORIZATION_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>session_user::text
     or v_job.lease_fence<>p_lease_fence or v_job.lease_until<=v_now then
    raise exception 'EVALUATION_VERIFIER_JOB_LEASE_LOST' using errcode = 'P0001';
  end if;
  v_source := private.read_evaluation_deliverable_sources_v1(v_job.workspace_id,v_job.attempt_id,v_job.evaluation_id);
  if v_source#>>'{candidateManifest,digest}' is distinct from v_job.candidate_manifest_digest
     or v_source#>>'{candidateManifest,body,contentSha256}' is distinct from p_candidate_bytes_digest then
    raise exception 'EVALUATION_VERIFIER_CANDIDATE_AUTHORIZATION_MISMATCH' using errcode = '23514';
  end if;
  v_policy := private.read_evaluation_gate_policy(
    v_source#>>'{evaluationInput,evaluationPolicyRevision}',v_source#>>'{evaluationInput,rubricDigest}');
  if v_policy is null or v_policy->>'policyDigest' is distinct from p_policy_digest then
    raise exception 'EVALUATION_VERIFIER_POLICY_AUTHORIZATION_MISMATCH' using errcode = '23514';
  end if;
  if v_job.authorization_id is not null then
    if v_job.authorization_assessment_input_digest is distinct from p_assessment_input_digest
       or v_job.authorization_candidate_bytes_digest is distinct from p_candidate_bytes_digest
       or v_job.authorization_policy_digest is distinct from p_policy_digest then
      raise exception 'EVALUATION_VERIFIER_AUTHORIZATION_CONFLICT' using errcode = '23514';
    end if;
  else
    update private.evaluation_verifier_jobs j set authorization_id=gen_random_uuid(),
      authorization_assessment_input_digest=p_assessment_input_digest,
      authorization_candidate_bytes_digest=p_candidate_bytes_digest,
      authorization_policy_digest=p_policy_digest,authorized_at=v_now,updated_at=v_now
     where j.job_id=v_job.job_id returning * into v_job;
  end if;
  return jsonb_build_object('schemaVersion',1,'authorizationId',v_job.authorization_id,
    'workspaceId',v_job.workspace_id,'assessmentInputDigest',v_job.authorization_assessment_input_digest,
    'candidateBytesDigest',v_job.authorization_candidate_bytes_digest,'policyDigest',v_job.authorization_policy_digest,
    'verifierProcessIdentity','noitra_verifier','authorizedAtUtc',v_job.authorized_at);
end
$$;

create function private.persist_authorized_evaluation_verifier_assessment_v1(
  p_job_id uuid,p_lease_fence bigint,p_authorization_id uuid,p_workspace_id uuid,
  p_input jsonb,p_canonical_input bytea,p_input_digest text,p_result jsonb,p_canonical_result bytea,
  p_canonical_result_body bytea,p_canonical_receipts bytea[],p_result_digest text,
  p_attestations jsonb,p_canonical_attestations bytea[]
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.evaluation_verifier_jobs%rowtype;
  v_source jsonb;
  v_ack jsonb;
  v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or p_job_id is null or p_lease_fence is null or p_authorization_id is null then
    raise exception 'EVALUATION_VERIFIER_PERSISTENCE_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.lease_fence<>p_lease_fence or v_job.authorization_id<>p_authorization_id then
    raise exception 'EVALUATION_VERIFIER_JOB_AUTHORIZATION_INVALID' using errcode = '42501';
  end if;
  if v_job.state='completed' then
    if v_job.authorization_assessment_input_digest is distinct from p_input_digest then
      raise exception 'EVALUATION_VERIFIER_PERSISTENCE_CONFLICT' using errcode = '23514';
    end if;
    return v_job.persisted_ack;
  end if;
  if v_job.state<>'leased' or v_job.lease_owner<>session_user::text or v_job.lease_until<=v_now
     or v_job.workspace_id is distinct from p_workspace_id
     or v_job.authorization_assessment_input_digest is distinct from p_input_digest
     or p_input->>'candidateManifestDigest' is distinct from v_job.candidate_manifest_digest then
    raise exception 'EVALUATION_VERIFIER_JOB_LEASE_LOST' using errcode = 'P0001';
  end if;
  v_source := private.read_evaluation_deliverable_sources_v1(v_job.workspace_id,v_job.attempt_id,v_job.evaluation_id);
  if p_input->>'runId' is distinct from v_source#>>'{evaluationInput,runId}'
     or p_input->>'laneId' is distinct from v_source#>>'{evaluationInput,laneId}'
     or p_input->>'stageGeneration' is distinct from v_source#>>'{evaluationInput,stageGeneration}'
     or p_input->>'subjectManifestDigest' is distinct from v_source#>>'{evaluationInput,subjectManifestDigest}'
     or p_input->>'intakeDigest' is distinct from v_source#>>'{evaluationInput,intakeDigest}'
     or p_input->>'rubricDigest' is distinct from v_source#>>'{evaluationInput,rubricDigest}'
     or p_input->>'scopeDigest' is distinct from v_source#>>'{evaluationInput,scopeDigest}'
     or p_input->>'evaluationPolicyRevision' is distinct from v_source#>>'{evaluationInput,evaluationPolicyRevision}'
     or p_input->'gates' is distinct from v_source#>'{evaluationInput,gates}'
     or v_source#>>'{candidateManifest,body,contentSha256}' is distinct from v_job.authorization_candidate_bytes_digest then
    raise exception 'EVALUATION_VERIFIER_ASSESSMENT_SUBJECT_MISMATCH' using errcode = '23514';
  end if;
  v_ack := private.persist_evaluation_assessment_with_attestations(
    p_workspace_id,p_input,p_canonical_input,p_input_digest,p_result,p_canonical_result,
    p_canonical_result_body,p_canonical_receipts,p_result_digest,p_attestations,p_canonical_attestations);
  update private.evaluation_verifier_jobs j set state='completed',completed_evaluation_id=(v_ack->>'evaluationId')::uuid,
    completed_result_digest=v_ack->>'resultDigest',persisted_ack=v_ack,completed_at=v_now,
    lease_owner=null,lease_until=null,updated_at=v_now where j.job_id=v_job.job_id;
  return v_ack;
end
$$;

alter function private.request_evaluation_verifier_job_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
alter function private.claim_evaluation_verifier_job_v1(integer) owner to noitra_rpc_owner;
alter function private.renew_evaluation_verifier_job_v1(uuid,bigint,integer) owner to noitra_rpc_owner;
alter function private.authorize_evaluation_verifier_assessment_v1(uuid,bigint,text,text,text) owner to noitra_rpc_owner;
alter function private.persist_authorized_evaluation_verifier_assessment_v1(uuid,bigint,uuid,uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  owner to noitra_rpc_owner;
alter function private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  owner to noitra_rpc_owner;

revoke all on function private.request_evaluation_verifier_job_v1(uuid,uuid,uuid),
  private.claim_evaluation_verifier_job_v1(integer),
  private.renew_evaluation_verifier_job_v1(uuid,bigint,integer),
  private.authorize_evaluation_verifier_assessment_v1(uuid,bigint,text,text,text),
  private.persist_authorized_evaluation_verifier_assessment_v1(uuid,bigint,uuid,uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
revoke all on function private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
grant execute on function private.request_evaluation_verifier_job_v1(uuid,uuid,uuid) to noitra_worker;
grant execute on function private.claim_evaluation_verifier_job_v1(integer),
  private.renew_evaluation_verifier_job_v1(uuid,bigint,integer),
  private.authorize_evaluation_verifier_assessment_v1(uuid,bigint,text,text,text),
  private.persist_authorized_evaluation_verifier_assessment_v1(uuid,bigint,uuid,uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  to noitra_verifier;
grant execute on function private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])
  to noitra_rpc_owner;

reset role;
commit;
