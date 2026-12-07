-- Queue one bounded publication attempt after the independent verifier commits.
begin;

grant select, insert, update on private.evaluation_verifier_jobs,
  private.evaluation_assessment_records, private.evaluation_gate_requirements,
  private.evaluation_gate_receipts, private.evaluation_gate_attestations,
  private.evaluation_release_reports
  to noitra_rpc_owner;
grant select on public.lane_results to noitra_rpc_owner;
grant select, update on public.runs, public.run_lanes, public.jobs, public.submission_keys to noitra_rpc_owner;
grant select, insert on public.run_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.evaluated_result_publication_jobs (
  job_id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  attempt_id uuid not null,
  evaluation_id uuid not null,
  state text not null default 'queued'
    check (state in ('queued','leased','published','withheld','dead_letter')),
  attempt_count integer not null default 0 check (attempt_count between 0 and 12),
  lease_owner text,
  lease_fence bigint not null default 0 check (lease_fence >= 0),
  lease_until timestamptz,
  available_at timestamptz not null default clock_timestamp(),
  last_failure_code text,
  outcome jsonb,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  unique (workspace_id, attempt_id, evaluation_id),
  foreign key (workspace_id, attempt_id)
    references private.execution_attempts(workspace_id, attempt_id) on delete restrict,
  foreign key (workspace_id, evaluation_id)
    references private.evaluation_assessment_records(workspace_id, evaluation_id) on delete restrict,
  check ((state = 'leased') = (lease_owner is not null)
    and (lease_owner is null) = (lease_until is null)),
  check ((state in ('published','withheld','dead_letter')) = (completed_at is not null)),
  check ((state in ('published','withheld')) = (outcome is not null))
);
create index evaluated_result_publication_claim
  on private.evaluated_result_publication_jobs(state, available_at, created_at, job_id);
alter table private.evaluated_result_publication_jobs enable row level security;
revoke all on private.evaluated_result_publication_jobs
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_verifier;
grant select, insert, update on private.evaluated_result_publication_jobs to noitra_rpc_owner;

create function private.enqueue_evaluated_result_publication_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_evaluation private.evaluation_assessment_records%rowtype;
  v_run public.runs%rowtype;
begin
  if new.state <> 'completed' or old.state = 'completed' then return new; end if;
  select * into v_evaluation from private.evaluation_assessment_records e
   where e.workspace_id=new.workspace_id and e.evaluation_id=new.evaluation_id;
  if not found or v_evaluation.attempt_id is distinct from new.attempt_id
     or v_evaluation.overall not in ('all_pass','failed','incomplete') then
    raise exception 'EVALUATED_RESULT_PUBLICATION_SOURCE_INVALID' using errcode = '23514';
  end if;
  select * into v_run from public.runs r where r.workspace_id=new.workspace_id and r.id=v_evaluation.run_id;
  if not found or v_run.kind<>'work' or v_run.manifest->>'profile'<>'live'
     or (select count(*) from public.run_lanes l where l.workspace_id=new.workspace_id
       and l.run_id=v_evaluation.run_id)<>1 then
    return new;
  end if;
  insert into private.evaluated_result_publication_jobs(workspace_id,attempt_id,evaluation_id)
  values(new.workspace_id,new.attempt_id,new.evaluation_id)
  on conflict (workspace_id,attempt_id,evaluation_id) do nothing;
  return new;
end
$$;
alter function private.enqueue_evaluated_result_publication_v1() owner to noitra_rpc_owner;
create trigger evaluation_verifier_completion_publication_outbox
  after update of state on private.evaluation_verifier_jobs
  for each row execute function private.enqueue_evaluated_result_publication_v1();
insert into private.evaluated_result_publication_jobs(workspace_id,attempt_id,evaluation_id)
select j.workspace_id,j.attempt_id,j.evaluation_id
  from private.evaluation_verifier_jobs j
 where j.state='completed' and j.completed_evaluation_id=j.evaluation_id
on conflict (workspace_id,attempt_id,evaluation_id) do nothing;

create function private.read_evaluation_gate_attestations_for_publication_v1(
  p_workspace_id uuid,p_attempt_id uuid,p_evaluation_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_expected integer;
  v_actual integer;
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_workspace_id is null or p_attempt_id is null or p_evaluation_id is null then
    raise exception 'EVALUATION_PUBLICATION_ATTESTATION_READ_DENIED' using errcode = '42501';
  end if;
  if not exists (select 1 from private.evaluation_verifier_jobs j
    where j.workspace_id=p_workspace_id and j.attempt_id=p_attempt_id
      and j.evaluation_id=p_evaluation_id and j.state='completed'
      and j.completed_evaluation_id=p_evaluation_id) then
    raise exception 'EVALUATION_PUBLICATION_VERIFIER_INCOMPLETE' using errcode = '23514';
  end if;
  select count(*)::integer into v_expected from private.evaluation_gate_requirements g
   where g.workspace_id=p_workspace_id and g.evaluation_id=p_evaluation_id
     and g.applicability='applicable';
  select coalesce(jsonb_agg(a.attestation order by a.gate_id),'[]'::jsonb),count(*)::integer
    into v_result,v_actual
    from private.evaluation_gate_requirements g
    join private.evaluation_gate_receipts r on r.workspace_id=g.workspace_id
      and r.evaluation_id=g.evaluation_id and r.gate_id=g.gate_id
    join private.evaluation_gate_attestations a on a.workspace_id=r.workspace_id
      and a.evaluation_id=r.evaluation_id and a.gate_id=r.gate_id
      and a.receipt_digest=r.receipt_digest
   where g.workspace_id=p_workspace_id and g.evaluation_id=p_evaluation_id
     and g.applicability='applicable';
  if v_expected is null or v_expected=0 or v_actual<>v_expected then
    raise exception 'EVALUATION_PUBLICATION_ATTESTATION_SET_INCOMPLETE' using errcode = '23514';
  end if;
  return jsonb_build_object('schemaVersion',1,'workspaceId',p_workspace_id,
    'attemptId',p_attempt_id,'evaluationId',p_evaluation_id,'attestations',v_result);
end
$$;

create function private.claim_evaluated_result_publication_job_v1(p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.evaluated_result_publication_jobs%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_lease_seconds is null or p_lease_seconds not between 15 and 300 then
    raise exception 'EVALUATED_RESULT_PUBLICATION_CLAIM_DENIED' using errcode = '42501';
  end if;
  update private.evaluated_result_publication_jobs j set state='dead_letter',
    lease_owner=null,lease_until=null,last_failure_code='PUBLICATION_RETRY_LIMIT',
    completed_at=v_now,updated_at=v_now
   where j.state='leased' and j.lease_until<=v_now and j.attempt_count>=12;
  select * into v_job from private.evaluated_result_publication_jobs j
   where j.attempt_count<12 and ((j.state='queued' and j.available_at<=v_now)
      or (j.state='leased' and j.lease_until<=v_now))
   order by j.available_at,j.created_at,j.job_id for update skip locked limit 1;
  if not found then return null; end if;
  update private.evaluated_result_publication_jobs j set state='leased',
    lease_owner=session_user::text,lease_fence=j.lease_fence+1,
    lease_until=v_now+make_interval(secs=>p_lease_seconds),
    attempt_count=j.attempt_count+1,updated_at=v_now
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,
    'workspaceId',v_job.workspace_id,'attemptId',v_job.attempt_id,
    'evaluationId',v_job.evaluation_id,'leaseFence',v_job.lease_fence::text,
    'leaseUntilUtc',v_job.lease_until,'attemptCount',v_job.attempt_count);
end
$$;

create function private.renew_evaluated_result_publication_job_v1(
  p_job_id uuid,p_lease_fence bigint,p_lease_seconds integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluated_result_publication_jobs%rowtype; v_now timestamptz := clock_timestamp();
  v_attempt private.execution_attempts%rowtype;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_open_lanes boolean;
  v_run_status text;
  v_seq bigint;
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence<1
     or p_lease_seconds is null or p_lease_seconds not between 15 and 300 then
    raise exception 'EVALUATED_RESULT_PUBLICATION_RENEW_DENIED' using errcode = '42501';
  end if;
  update private.evaluated_result_publication_jobs j
     set lease_until=v_now+make_interval(secs=>p_lease_seconds),updated_at=v_now
   where j.job_id=p_job_id and j.state='leased' and j.lease_owner=session_user::text
     and j.lease_fence=p_lease_fence and j.lease_until>v_now returning * into v_job;
  if not found then raise exception 'EVALUATED_RESULT_PUBLICATION_LEASE_LOST' using errcode = 'P0001'; end if;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,
    'leaseFence',v_job.lease_fence::text,'leaseUntilUtc',v_job.lease_until);
end
$$;

create function private.finish_evaluated_result_publication_job_v1(
  p_job_id uuid,p_lease_fence bigint,p_outcome jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluated_result_publication_jobs%rowtype; v_now timestamptz := clock_timestamp();
  v_attempt private.execution_attempts%rowtype;
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_open_lanes boolean;
  v_run_status text;
  v_seq bigint;
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence<1
     or jsonb_typeof(p_outcome) is distinct from 'object' then
    raise exception 'EVALUATED_RESULT_PUBLICATION_FINISH_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluated_result_publication_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>session_user::text
     or v_job.lease_fence<>p_lease_fence or v_job.lease_until<=v_now then
    raise exception 'EVALUATED_RESULT_PUBLICATION_LEASE_LOST' using errcode = 'P0001';
  end if;
  if p_outcome->>'status'='published'
     and p_outcome - array['schemaVersion','status','receipt']::text[]='{}'::jsonb
     and p_outcome->>'schemaVersion'='1'
     and jsonb_typeof(p_outcome->'receipt')='object'
     and p_outcome->'receipt' - array['schemaVersion','state','replayed','runId','laneId',
       'contentSha256','evaluationDigest','releaseReportDigest']::text[]='{}'::jsonb
     and p_outcome->'receipt' ?& array['schemaVersion','state','replayed','runId','laneId',
       'contentSha256','evaluationDigest','releaseReportDigest']
     and p_outcome#>>'{receipt,state}'='published'
     and p_outcome#>>'{receipt,runId}'=(select a.run_id::text from private.execution_attempts a
       where a.workspace_id=v_job.workspace_id and a.attempt_id=v_job.attempt_id)
     and p_outcome#>>'{receipt,laneId}'=(select a.lane_id::text from private.execution_attempts a
       where a.workspace_id=v_job.workspace_id and a.attempt_id=v_job.attempt_id)
     and exists (select 1
       from private.execution_attempts a
       join public.lane_results lr on lr.workspace_id=a.workspace_id and lr.run_id=a.run_id
         and lr.lane_id=a.lane_id and lr.execution_profile='live'
         and lr.payload->>'kind'='evaluated_answer'
       join private.evaluation_release_reports rr on rr.workspace_id=lr.workspace_id
         and rr.run_id=lr.run_id and rr.lane_id=lr.lane_id
       where a.workspace_id=v_job.workspace_id and a.attempt_id=v_job.attempt_id
         and rr.evaluation_id=v_job.evaluation_id and rr.candidate_attempt_id=a.attempt_id
         and rr.candidate_digest=a.candidate_digest
         and lr.payload->>'candidateManifestDigest'=a.candidate_manifest->>'digest'
         and p_outcome#>>'{receipt,contentSha256}'=lr.payload->>'contentSha256'
         and p_outcome#>>'{receipt,evaluationDigest}'=lr.payload->>'evaluationDigest'
         and p_outcome#>>'{receipt,releaseReportDigest}'=rr.report_digest) then
    update private.evaluated_result_publication_jobs j set state='published',outcome=p_outcome,
      lease_owner=null,lease_until=null,completed_at=v_now,updated_at=v_now,last_failure_code=null
     where j.job_id=v_job.job_id returning * into v_job;
  elsif p_outcome->>'status'='withheld'
     and p_outcome - array['schemaVersion','status','reasonCode']::text[]='{}'::jsonb
     and p_outcome->>'schemaVersion'='1'
     and p_outcome->>'reasonCode' in ('CANDIDATE_INELIGIBLE','EVALUATION_INELIGIBLE',
       'ATTESTATION_UNAVAILABLE','RELEASE_EVIDENCE_INVALID') then
    select * into v_attempt from private.execution_attempts a
     where a.workspace_id=v_job.workspace_id and a.attempt_id=v_job.attempt_id for share;
    if not found then raise exception 'EVALUATED_RESULT_PUBLICATION_ATTEMPT_UNAVAILABLE' using errcode = '23514'; end if;
    select * into v_run from public.runs r where r.workspace_id=v_job.workspace_id and r.id=v_attempt.run_id for update;
    if not found then raise exception 'EVALUATED_RESULT_PUBLICATION_RUN_UNAVAILABLE' using errcode = '23514'; end if;
    select * into v_lane from public.run_lanes l where l.workspace_id=v_job.workspace_id
      and l.run_id=v_attempt.run_id and l.id=v_attempt.lane_id for update;
    if not found then raise exception 'EVALUATED_RESULT_PUBLICATION_LANE_UNAVAILABLE' using errcode = '23514'; end if;
    if v_run.status in ('queued','running') and v_run.kind='work'
       and v_run.manifest->>'profile'='live' and v_lane.status in ('queued','running') then
      if exists(select 1 from public.lane_results lr where lr.workspace_id=v_job.workspace_id
        and lr.run_id=v_attempt.run_id and lr.lane_id=v_attempt.lane_id) then
        raise exception 'EVALUATED_RESULT_PUBLICATION_ALREADY_PUBLISHED' using errcode = '23514';
      end if;
      update public.jobs set state='failed',gate_state='blocked',lease_owner=null,lease_until=null
       where workspace_id=v_job.workspace_id and run_id=v_attempt.run_id and lane_id=v_attempt.lane_id
         and state in ('ready','leased') and gate_state='execution';
      if not found then raise exception 'EVALUATED_RESULT_PUBLICATION_STAGE_UNAVAILABLE' using errcode = 'P0001'; end if;
      update public.run_lanes set status='failed'
       where workspace_id=v_job.workspace_id and run_id=v_attempt.run_id and id=v_attempt.lane_id
         and status in ('queued','running');
      if not found then raise exception 'EVALUATED_RESULT_PUBLICATION_LANE_CONFLICT' using errcode = 'P0001'; end if;
      select exists(select 1 from public.run_lanes l where l.workspace_id=v_job.workspace_id
        and l.run_id=v_attempt.run_id and l.status in ('queued','running')) into v_open_lanes;
      v_run_status := case when v_open_lanes then 'running' else 'incomplete' end;
      update public.runs set status=v_run_status,status_version=status_version+1,updated_at=v_now
       where workspace_id=v_job.workspace_id and id=v_attempt.run_id and status in ('queued','running');
      if not found then raise exception 'EVALUATED_RESULT_PUBLICATION_RUN_CONFLICT' using errcode = 'P0001'; end if;
      select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
       where e.workspace_id=v_job.workspace_id and e.run_id=v_attempt.run_id;
      insert into public.run_events(workspace_id,run_id,seq,kind,payload)
      values(v_job.workspace_id,v_attempt.run_id,v_seq,'ExecutionFailed',jsonb_build_object(
        'schemaVersion',1,'runId',v_attempt.run_id,'seq',v_seq,'laneId',v_attempt.lane_id,
        'stage','evaluation','stageDisposition','failed','reasonCategory',p_outcome->>'reasonCode'));
      if not v_open_lanes then
        insert into public.run_events(workspace_id,run_id,seq,kind,payload)
        values(v_job.workspace_id,v_attempt.run_id,v_seq+1,'RunTerminal',jsonb_build_object(
          'status','incomplete','profile',v_run.manifest->>'profile'));
        update public.submission_keys set retain_until=v_now+interval '7 days'
         where workspace_id=v_job.workspace_id and run_id=v_attempt.run_id;
      end if;
    end if;
    update private.evaluated_result_publication_jobs j set state='withheld',outcome=p_outcome,
      lease_owner=null,lease_until=null,completed_at=v_now,updated_at=v_now,last_failure_code=p_outcome->>'reasonCode'
     where j.job_id=v_job.job_id returning * into v_job;
  else
    raise exception 'EVALUATED_RESULT_PUBLICATION_OUTCOME_INVALID' using errcode = '23514';
  end if;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,
    'leaseFence',v_job.lease_fence::text,'state',v_job.state,'completedAtUtc',v_job.completed_at);
end
$$;

create function private.defer_evaluated_result_publication_job_v1(
  p_job_id uuid,p_lease_fence bigint,p_failure_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluated_result_publication_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence<1
     or p_failure_code not in ('PUBLICATION_SOURCE_UNAVAILABLE','PUBLICATION_SOURCE_INVALID',
       'PUBLICATION_CANDIDATE_UNAVAILABLE','PUBLICATION_ATTESTATION_UNAVAILABLE',
       'PUBLICATION_REPORT_UNAVAILABLE','PUBLICATION_DATABASE_UNAVAILABLE',
       'PUBLICATION_ACK_INVALID','PUBLICATION_INTERNAL_ERROR') then
    raise exception 'EVALUATED_RESULT_PUBLICATION_DEFER_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluated_result_publication_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>session_user::text
     or v_job.lease_fence<>p_lease_fence or v_job.lease_until<=v_now then
    raise exception 'EVALUATED_RESULT_PUBLICATION_LEASE_LOST' using errcode = 'P0001';
  end if;
  update private.evaluated_result_publication_jobs j set
    state=case when v_job.attempt_count>=12 then 'dead_letter' else 'queued' end,
    lease_owner=null,lease_until=null,
    available_at=case when v_job.attempt_count>=12 then v_now
      else v_now+make_interval(secs=>least(900,15*(1 << least(greatest(v_job.attempt_count-1,0),6)))) end,
    last_failure_code=p_failure_code,
    completed_at=case when v_job.attempt_count>=12 then v_now else null end,updated_at=v_now
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,
    'leaseFence',v_job.lease_fence::text,'state',v_job.state,
    'availableAtUtc',case when v_job.state='queued' then v_job.available_at else null end,
    'lastFailureCode',v_job.last_failure_code);
end
$$;

alter function private.read_evaluation_gate_attestations_for_publication_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
alter function private.claim_evaluated_result_publication_job_v1(integer) owner to noitra_rpc_owner;
alter function private.renew_evaluated_result_publication_job_v1(uuid,bigint,integer) owner to noitra_rpc_owner;
alter function private.finish_evaluated_result_publication_job_v1(uuid,bigint,jsonb) owner to noitra_rpc_owner;
alter function private.defer_evaluated_result_publication_job_v1(uuid,bigint,text) owner to noitra_rpc_owner;
revoke all on function private.read_evaluation_gate_attestations_for_publication_v1(uuid,uuid,uuid),
  private.claim_evaluated_result_publication_job_v1(integer),
  private.renew_evaluated_result_publication_job_v1(uuid,bigint,integer),
  private.finish_evaluated_result_publication_job_v1(uuid,bigint,jsonb),
  private.defer_evaluated_result_publication_job_v1(uuid,bigint,text)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
grant execute on function private.read_evaluation_gate_attestations_for_publication_v1(uuid,uuid,uuid),
  private.claim_evaluated_result_publication_job_v1(integer),
  private.renew_evaluated_result_publication_job_v1(uuid,bigint,integer),
  private.finish_evaluated_result_publication_job_v1(uuid,bigint,jsonb),
  private.defer_evaluated_result_publication_job_v1(uuid,bigint,text) to noitra_worker;
reset role;
commit;
