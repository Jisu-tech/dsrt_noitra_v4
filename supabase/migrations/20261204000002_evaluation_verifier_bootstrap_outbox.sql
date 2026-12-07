-- Durable at-least-once bootstrap work. The seed and verifier-job operations
-- from migration 242 are idempotent; this outbox survives worker crashes.
begin;

grant select on private.execution_attempts, private.plan_decisions, private.plan_candidates,
  private.evaluation_verifier_jobs to noitra_rpc_owner;
grant select on public.route_bindings, public.route_decisions, public.route_binding_invalidation_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.evaluation_verifier_bootstrap_jobs (
  job_id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  attempt_id uuid not null,
  state text not null default 'queued' check (state in ('queued','leased','completed','dead_letter')),
  attempt_count integer not null default 0 check (attempt_count between 0 and 2147483647),
  available_at timestamptz not null default clock_timestamp(),
  lease_owner text,
  lease_fence bigint not null default 0 check (lease_fence >= 0),
  lease_until timestamptz,
  last_failure_code text check (last_failure_code is null or last_failure_code in (
    'BOOTSTRAP_SOURCE_UNAVAILABLE','BOOTSTRAP_SOURCE_INVALID','BOOTSTRAP_CANDIDATE_UNAVAILABLE',
    'BOOTSTRAP_POLICY_UNAVAILABLE','BOOTSTRAP_POLICY_INVALID','BOOTSTRAP_SEED_UNAVAILABLE',
    'BOOTSTRAP_PERSISTENCE_UNAVAILABLE','BOOTSTRAP_ACK_INVALID')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  unique (workspace_id,attempt_id),
  foreign key (workspace_id,attempt_id)
    references private.execution_attempts(workspace_id,attempt_id) on delete restrict,
  check ((state='leased') = (lease_owner is not null)
    and (state='leased') = (lease_until is not null)),
  check ((state='completed') = (completed_at is not null)),
  check (state not in ('completed','dead_letter') or lease_owner is null and lease_until is null)
);
create index evaluation_verifier_bootstrap_claim
  on private.evaluation_verifier_bootstrap_jobs(state,available_at,lease_until,created_at,job_id);
alter table private.evaluation_verifier_bootstrap_jobs enable row level security;
revoke all on private.evaluation_verifier_bootstrap_jobs
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
grant select,insert,update on private.evaluation_verifier_bootstrap_jobs to noitra_rpc_owner;

create function private.enqueue_evaluation_verifier_bootstrap_attempt_v1(
  p_workspace_id uuid,p_attempt_id uuid
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_attempt private.execution_attempts%rowtype;
  v_binding public.route_bindings%rowtype;
  v_decision public.route_decisions%rowtype;
  v_candidate private.plan_candidates%rowtype;
  v_plan jsonb;
  v_inserted integer;
begin
  if p_workspace_id is null or p_attempt_id is null then return false; end if;
  select * into v_attempt from private.execution_attempts a
   where a.workspace_id=p_workspace_id and a.attempt_id=p_attempt_id for share;
  if not found or v_attempt.dispatch_state <> 'finished' or v_attempt.content_state <> 'candidate_ready'
     or v_attempt.settlement_state not in ('settled','adjusted') then return false; end if;
  select * into v_binding from public.route_bindings b
   where b.workspace_id=p_workspace_id and b.route_binding_id=v_attempt.route_binding_id
     and b.run_id=v_attempt.run_id and b.lane_id=v_attempt.lane_id
     and b.stage_generation=v_attempt.stage_generation for share;
  if not found or v_binding.binding_digest is distinct from v_attempt.route_binding_digest
     or exists (select 1 from public.route_binding_invalidation_events i
       where i.workspace_id=p_workspace_id and i.route_binding_id=v_binding.route_binding_id
         and i.run_id=v_attempt.run_id and i.lane_id=v_attempt.lane_id
         and i.stage_generation=v_attempt.stage_generation) then return false; end if;
  select * into v_decision from public.route_decisions d
   where d.workspace_id=p_workspace_id and d.route_decision_id=v_binding.route_decision_id
     and d.run_id=v_attempt.run_id and d.lane_id=v_attempt.lane_id
     and d.stage_generation=v_attempt.stage_generation and d.decision_kind='search'
     and d.status in ('selected','selected_approximate') for share;
  if not found or v_decision.route_decision_digest is distinct from v_binding.route_decision_digest
     or v_decision.plan_digest is distinct from v_binding.binding_body->>'planDigest'
     or v_decision.plan_candidate_id is null or v_decision.plan_decision_id is null then return false; end if;
  select pc.* into v_candidate from private.plan_candidates pc
   join private.plan_decisions pd on pd.workspace_id=pc.workspace_id
     and pd.decision_id=pc.decision_id and pd.run_id=v_attempt.run_id
     and pd.lane_id=v_attempt.lane_id and pd.stage_generation=v_attempt.stage_generation
     and pd.is_winner and pd.status in ('prepared','partial')
   where pc.workspace_id=p_workspace_id and pc.decision_id=v_decision.plan_decision_id
     and pc.candidate_id=v_decision.plan_candidate_id for share of pc,pd;
  if not found then return false; end if;
  v_plan := v_decision.decision_input->'plan';
  if v_candidate.candidate_digest is distinct from v_decision.plan_digest
     or v_plan->>'digest' is distinct from v_candidate.candidate_digest
     or v_plan->'body' is distinct from v_candidate.candidate_body
     or v_plan->'resourceUpperBound' is distinct from v_candidate.resource_upper_bound
     or v_candidate.candidate_body->>'lane' <> 'noitra'
     or v_candidate.candidate_body->'evaluationProfile' is null
     or (case when jsonb_typeof(v_candidate.candidate_body->'finalPorts')='array'
       then jsonb_array_length(v_candidate.candidate_body->'finalPorts') <> 1 else true end)
     or v_candidate.candidate_body->'finalPorts'->0->>'nodeId' is distinct from v_attempt.node_id
     or not exists (select 1 from jsonb_array_elements(v_candidate.candidate_body->'nodes') n(value)
       where n.value->>'id'=v_attempt.node_id and n.value->>'kind'='generate') then return false; end if;

  insert into private.evaluation_verifier_bootstrap_jobs(workspace_id,attempt_id)
  values (p_workspace_id,p_attempt_id) on conflict (workspace_id,attempt_id) do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted = 1;
end
$$;

create function private.enqueue_settled_evaluation_verifier_bootstrap_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.dispatch_state='finished' and new.content_state='candidate_ready'
     and new.settlement_state in ('settled','adjusted') then
    perform private.enqueue_evaluation_verifier_bootstrap_attempt_v1(new.workspace_id,new.attempt_id);
  end if;
  return new;
end
$$;
create trigger execution_attempt_verifier_bootstrap_outbox
after insert or update of dispatch_state,content_state,settlement_state,candidate_manifest
on private.execution_attempts for each row
execute function private.enqueue_settled_evaluation_verifier_bootstrap_v1();

-- Backfill eligible candidates settled before the outbox was installed.
select private.enqueue_evaluation_verifier_bootstrap_attempt_v1(a.workspace_id,a.attempt_id)
  from private.execution_attempts a
 where a.dispatch_state='finished' and a.content_state='candidate_ready'
   and a.settlement_state in ('settled','adjusted');

create function private.claim_evaluation_verifier_bootstrap_job_v1(p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_bootstrap_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_lease_seconds is null or p_lease_seconds not between 15 and 300 then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_CLAIM_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_bootstrap_jobs j
   where (j.state='queued' and j.available_at<=v_now)
      or (j.state='leased' and j.lease_until<=v_now)
   order by j.available_at,j.created_at,j.job_id for update skip locked limit 1;
  if not found then return null; end if;
  update private.evaluation_verifier_bootstrap_jobs j set state='leased',lease_owner=session_user::text,
    lease_fence=j.lease_fence+1,lease_until=v_now+make_interval(secs=>p_lease_seconds),
    attempt_count=j.attempt_count+1,updated_at=v_now
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'workspaceId',v_job.workspace_id,
    'attemptId',v_job.attempt_id,'leaseFence',v_job.lease_fence::text,'leaseUntilUtc',v_job.lease_until,
    'attemptCount',v_job.attempt_count);
end
$$;

create function private.renew_evaluation_verifier_bootstrap_job_v1(
  p_job_id uuid,p_lease_fence bigint,p_lease_seconds integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_bootstrap_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence<1
     or p_lease_seconds is null or p_lease_seconds not between 15 and 300 then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_RENEW_DENIED' using errcode = '42501';
  end if;
  update private.evaluation_verifier_bootstrap_jobs j
     set lease_until=v_now+make_interval(secs=>p_lease_seconds),updated_at=v_now
   where j.job_id=p_job_id and j.state='leased' and j.lease_owner=session_user::text
     and j.lease_fence=p_lease_fence and j.lease_until>v_now
   returning * into v_job;
  if not found then raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_LEASE_LOST' using errcode = 'P0001'; end if;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,
    'leaseFence',v_job.lease_fence::text,'leaseUntilUtc',v_job.lease_until);
end
$$;

create function private.complete_evaluation_verifier_bootstrap_job_v1(p_job_id uuid,p_lease_fence bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_bootstrap_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence<1 then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_COMPLETE_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_bootstrap_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>session_user::text
     or v_job.lease_fence<>p_lease_fence or v_job.lease_until<=v_now then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_LEASE_LOST' using errcode = 'P0001';
  end if;
  if not exists (select 1 from private.evaluation_verifier_jobs j
    where j.workspace_id=v_job.workspace_id and j.attempt_id=v_job.attempt_id) then
    raise exception 'EVALUATION_VERIFIER_JOB_NOT_ENQUEUED' using errcode = '23514';
  end if;
  update private.evaluation_verifier_bootstrap_jobs j set state='completed',lease_owner=null,
    lease_until=null,completed_at=v_now,updated_at=v_now,last_failure_code=null
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'leaseFence',v_job.lease_fence::text,
    'state',v_job.state,'completedAtUtc',v_job.completed_at);
end
$$;

create function private.defer_evaluation_verifier_bootstrap_job_v1(
  p_job_id uuid,p_lease_fence bigint,p_failure_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.evaluation_verifier_bootstrap_jobs%rowtype; v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_lease_fence is null or p_lease_fence<1
     or p_failure_code not in ('BOOTSTRAP_SOURCE_UNAVAILABLE','BOOTSTRAP_SOURCE_INVALID',
       'BOOTSTRAP_CANDIDATE_UNAVAILABLE','BOOTSTRAP_POLICY_UNAVAILABLE','BOOTSTRAP_POLICY_INVALID',
       'BOOTSTRAP_SEED_UNAVAILABLE','BOOTSTRAP_PERSISTENCE_UNAVAILABLE','BOOTSTRAP_ACK_INVALID') then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_DEFER_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_bootstrap_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'leased' or v_job.lease_owner<>session_user::text
     or v_job.lease_fence<>p_lease_fence or v_job.lease_until<=v_now then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_LEASE_LOST' using errcode = 'P0001';
  end if;
  update private.evaluation_verifier_bootstrap_jobs j
     set state=case when v_job.attempt_count >= 12 then 'dead_letter' else 'queued' end,
    lease_owner=null,lease_until=null,
    available_at=case when v_job.attempt_count >= 12 then v_now
      else v_now+make_interval(secs=>least(900,15*(1 << least(greatest(v_job.attempt_count-1,0),6)))) end,
    last_failure_code=p_failure_code,updated_at=v_now
   where j.job_id=v_job.job_id returning * into v_job;
  return jsonb_build_object('schemaVersion',1,'jobId',v_job.job_id,'leaseFence',v_job.lease_fence::text,
    'state',v_job.state,'availableAtUtc',case when v_job.state='queued' then v_job.available_at else null end,
    'lastFailureCode',v_job.last_failure_code);
end
$$;

-- Require a live bootstrap lease before the idempotent assessment seed and verifier
-- enqueue can commit. The outbox completion is in the same transaction.
create function private.bootstrap_evaluation_verifier_job_with_outbox_v1(
  p_bootstrap_job_id uuid,p_lease_fence bigint,
  p_workspace_id uuid,p_attempt_id uuid,
  p_candidate_handoff jsonb,p_canonical_handoff bytea,
  p_input jsonb,p_canonical_input bytea,p_input_digest text,
  p_result jsonb,p_canonical_result bytea,p_canonical_result_body bytea,p_result_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.evaluation_verifier_bootstrap_jobs%rowtype;
  v_ack jsonb;
  v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_bootstrap_job_id is null or p_lease_fence is null or p_lease_fence<1
     or p_workspace_id is null or p_attempt_id is null then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_bootstrap_jobs j
   where j.job_id=p_bootstrap_job_id for update;
  if not found or v_job.workspace_id is distinct from p_workspace_id
     or v_job.attempt_id is distinct from p_attempt_id or v_job.state<>'leased'
     or v_job.lease_owner<>session_user::text or v_job.lease_fence<>p_lease_fence
     or v_job.lease_until<=v_now then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_LEASE_LOST' using errcode = 'P0001';
  end if;
  v_ack := private.bootstrap_evaluation_verifier_job_v1(
    p_workspace_id,p_attempt_id,p_candidate_handoff,p_canonical_handoff,
    p_input,p_canonical_input,p_input_digest,p_result,p_canonical_result,p_canonical_result_body,p_result_digest);
  update private.evaluation_verifier_bootstrap_jobs j set state='completed',lease_owner=null,
    lease_until=null,completed_at=v_now,updated_at=v_now,last_failure_code=null
   where j.job_id=v_job.job_id;
  return v_ack;
end
$$;

alter function private.enqueue_evaluation_verifier_bootstrap_attempt_v1(uuid,uuid) owner to noitra_rpc_owner;
alter function private.enqueue_settled_evaluation_verifier_bootstrap_v1() owner to noitra_rpc_owner;
alter function private.claim_evaluation_verifier_bootstrap_job_v1(integer) owner to noitra_rpc_owner;
alter function private.renew_evaluation_verifier_bootstrap_job_v1(uuid,bigint,integer) owner to noitra_rpc_owner;
alter function private.complete_evaluation_verifier_bootstrap_job_v1(uuid,bigint) owner to noitra_rpc_owner;
alter function private.defer_evaluation_verifier_bootstrap_job_v1(uuid,bigint,text) owner to noitra_rpc_owner;
alter function private.bootstrap_evaluation_verifier_job_with_outbox_v1(uuid,bigint,uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)
  owner to noitra_rpc_owner;
revoke all on function private.enqueue_evaluation_verifier_bootstrap_attempt_v1(uuid,uuid),
  private.enqueue_settled_evaluation_verifier_bootstrap_v1(),
  private.claim_evaluation_verifier_bootstrap_job_v1(integer),
  private.renew_evaluation_verifier_bootstrap_job_v1(uuid,bigint,integer),
  private.complete_evaluation_verifier_bootstrap_job_v1(uuid,bigint),
  private.defer_evaluation_verifier_bootstrap_job_v1(uuid,bigint,text),
  private.bootstrap_evaluation_verifier_job_with_outbox_v1(uuid,bigint,uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
revoke all on function private.bootstrap_evaluation_verifier_job_v1(uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier;
grant execute on function private.claim_evaluation_verifier_bootstrap_job_v1(integer),
  private.renew_evaluation_verifier_bootstrap_job_v1(uuid,bigint,integer),
  private.complete_evaluation_verifier_bootstrap_job_v1(uuid,bigint),
  private.defer_evaluation_verifier_bootstrap_job_v1(uuid,bigint,text),
  private.bootstrap_evaluation_verifier_job_with_outbox_v1(uuid,bigint,uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)
  to noitra_worker;
reset role;
commit;
