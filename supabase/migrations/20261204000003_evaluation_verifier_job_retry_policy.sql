-- Bounded, observable retries for dedicated verifier jobs.
begin;

grant select, update on private.evaluation_verifier_jobs to noitra_rpc_owner;
set local role noitra_rpc_owner;

alter table private.evaluation_verifier_jobs
  add column available_at timestamptz not null default clock_timestamp(),
  add column last_failure_code text,
  add constraint evaluation_verifier_jobs_failure_code_check check (last_failure_code is null or last_failure_code in (
    'VERIFIER_CANDIDATE_UNAVAILABLE','VERIFIER_EVALUATION_UNAVAILABLE','VERIFIER_LEASE_EXPIRED'));
drop index private.evaluation_verifier_jobs_claim;
create index evaluation_verifier_jobs_claim
  on private.evaluation_verifier_jobs(state,available_at,lease_until,created_at,job_id);

create or replace function private.claim_evaluation_verifier_job_v1(p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user, 'noitra_verifier', 'member')
     or pg_catalog.pg_has_role(session_user, 'noitra_worker', 'member')
     or pg_catalog.pg_has_role(session_user, 'noitra_web', 'member')
     or p_lease_seconds is null or p_lease_seconds not between 15 and 300 then
    raise exception 'EVALUATION_VERIFIER_JOB_CLAIM_DENIED' using errcode = '42501';
  end if;
  update private.evaluation_verifier_jobs j
     set state='failed',lease_owner=null,lease_until=null,
         last_failure_code='VERIFIER_LEASE_EXPIRED',updated_at=v_now
   where j.state='leased' and j.lease_until<=v_now and j.attempt_count>=12;
  select * into v_job from private.evaluation_verifier_jobs j
   where j.attempt_count<12 and ((j.state='queued' and j.available_at<=v_now)
      or (j.state='leased' and j.lease_until<=v_now))
   order by j.available_at,j.created_at,j.job_id for update skip locked limit 1;
  if not found then return null; end if;
  update private.evaluation_verifier_jobs j set state='leased',lease_owner=session_user::text,
    lease_fence=j.lease_fence+1,lease_until=v_now+make_interval(secs=>p_lease_seconds),
    attempt_count=j.attempt_count+1,authorization_id=null,authorization_assessment_input_digest=null,
    authorization_candidate_bytes_digest=null,authorization_policy_digest=null,authorized_at=null,
    last_failure_code=null,updated_at=v_now
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'workspaceId',v_job.workspace_id,
    'attemptId',v_job.attempt_id,'evaluationId',v_job.evaluation_id,
    'candidateManifestDigest',v_job.candidate_manifest_digest,'leaseOwner',v_job.lease_owner,
    'leaseFence',v_job.lease_fence::text,'leaseUntilUtc',v_job.lease_until);
end
$$;

create function private.defer_evaluation_verifier_job_v1(
  p_job_id uuid,p_lease_fence bigint,p_failure_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence<1
     or p_failure_code is null
     or p_failure_code not in ('VERIFIER_CANDIDATE_UNAVAILABLE','VERIFIER_EVALUATION_UNAVAILABLE') then
    raise exception 'EVALUATION_VERIFIER_JOB_DEFER_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>session_user::text
     or v_job.lease_fence<>p_lease_fence or v_job.lease_until<=v_now then
    raise exception 'EVALUATION_VERIFIER_JOB_LEASE_LOST' using errcode = 'P0001';
  end if;
  update private.evaluation_verifier_jobs j
     set state=case when v_job.attempt_count>=12 then 'failed' else 'queued' end,
         lease_owner=null,lease_until=null,
         available_at=case when v_job.attempt_count>=12 then v_now
           else v_now+make_interval(secs=>least(900,15*(1 << least(greatest(v_job.attempt_count-1,0),6)))) end,
         last_failure_code=p_failure_code,updated_at=v_now
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'leaseFence',v_job.lease_fence::text,
    'state',v_job.state,'availableAtUtc',case when v_job.state='queued' then v_job.available_at else null end,
    'lastFailureCode',v_job.last_failure_code,'attemptCount',v_job.attempt_count);
end
$$;

alter function private.claim_evaluation_verifier_job_v1(integer) owner to noitra_rpc_owner;
alter function private.defer_evaluation_verifier_job_v1(uuid,bigint,text) owner to noitra_rpc_owner;
revoke all on function private.claim_evaluation_verifier_job_v1(integer),
  private.defer_evaluation_verifier_job_v1(uuid,bigint,text)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
grant execute on function private.claim_evaluation_verifier_job_v1(integer),
  private.defer_evaluation_verifier_job_v1(uuid,bigint,text) to noitra_verifier;

reset role;
commit;
