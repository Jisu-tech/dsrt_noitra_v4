-- Audited, rate-limited operator recovery for terminal evaluation queue items.
begin;

grant select, insert, update on private.evaluation_verifier_jobs,
  private.evaluation_verifier_bootstrap_jobs to noitra_rpc_owner;
set local role noitra_rpc_owner;

alter table private.evaluation_verifier_jobs
  add column operator_recovery_count smallint not null default 0
    check (operator_recovery_count between 0 and 3);
alter table private.evaluation_verifier_bootstrap_jobs
  add column operator_recovery_count smallint not null default 0
    check (operator_recovery_count between 0 and 3);

create table private.evaluation_verifier_job_recovery_events (
  recovery_event_id uuid primary key default gen_random_uuid(),
  queue_kind text not null check (queue_kind in ('verifier','bootstrap')),
  verifier_job_id uuid references private.evaluation_verifier_jobs(job_id) on delete restrict,
  bootstrap_job_id uuid references private.evaluation_verifier_bootstrap_jobs(job_id) on delete restrict,
  actor_login text not null,
  reason_code text not null check (reason_code in (
    'RECOVERED_DEPENDENCY','SOURCE_CORRECTED','POLICY_CORRECTED','OTHER_REVIEWED')),
  reference text not null check (reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,95}$'),
  previous_failure_code text not null,
  previous_attempt_count integer not null check (previous_attempt_count between 1 and 2147483647),
  recovery_ordinal smallint not null check (recovery_ordinal between 1 and 3),
  occurred_at timestamptz not null default clock_timestamp(),
  check ((queue_kind='verifier') = (verifier_job_id is not null)),
  check ((queue_kind='bootstrap') = (bootstrap_job_id is not null))
);
create unique index evaluation_verifier_job_recovery_ordinal
  on private.evaluation_verifier_job_recovery_events(verifier_job_id,recovery_ordinal)
  where verifier_job_id is not null;
create unique index evaluation_verifier_bootstrap_recovery_ordinal
  on private.evaluation_verifier_job_recovery_events(bootstrap_job_id,recovery_ordinal)
  where bootstrap_job_id is not null;
alter table private.evaluation_verifier_job_recovery_events enable row level security;
revoke all on private.evaluation_verifier_job_recovery_events
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier,noitra_registry_operator;
grant select,insert on private.evaluation_verifier_job_recovery_events to noitra_rpc_owner;

create function private.reject_evaluation_verifier_recovery_event_mutation_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'EVALUATION_VERIFIER_RECOVERY_EVENT_IMMUTABLE' using errcode = '42501';
end
$$;
create trigger evaluation_verifier_recovery_events_immutable
before update or delete on private.evaluation_verifier_job_recovery_events
for each row execute function private.reject_evaluation_verifier_recovery_event_mutation_v1();

create function private.recover_evaluation_verifier_job_v1(
  p_job_id uuid,p_expected_failure_code text,p_reason_code text,p_reference text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.evaluation_verifier_jobs%rowtype;
  v_event private.evaluation_verifier_job_recovery_events%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_registry_operator','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_expected_failure_code is null
     or p_expected_failure_code not in ('VERIFIER_CANDIDATE_UNAVAILABLE','VERIFIER_EVALUATION_UNAVAILABLE','VERIFIER_LEASE_EXPIRED')
     or p_reason_code is null or p_reason_code not in (
       'RECOVERED_DEPENDENCY','SOURCE_CORRECTED','POLICY_CORRECTED','OTHER_REVIEWED')
     or p_reference is null or p_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,95}$' then
    raise exception 'EVALUATION_VERIFIER_RECOVERY_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'failed' or v_job.last_failure_code is distinct from p_expected_failure_code then
    raise exception 'EVALUATION_VERIFIER_RECOVERY_STATE_MISMATCH' using errcode = '23514';
  end if;
  if v_job.operator_recovery_count>=3 then
    raise exception 'EVALUATION_VERIFIER_RECOVERY_LIMIT' using errcode = '23514';
  end if;
  insert into private.evaluation_verifier_job_recovery_events(
    queue_kind,verifier_job_id,actor_login,reason_code,reference,previous_failure_code,
    previous_attempt_count,recovery_ordinal,occurred_at)
  values ('verifier',v_job.job_id,session_user::text,p_reason_code,p_reference,v_job.last_failure_code,
    v_job.attempt_count,v_job.operator_recovery_count+1,v_now) returning * into v_event;
  update private.evaluation_verifier_jobs j set state='queued',attempt_count=0,available_at=v_now,
    last_failure_code=null,operator_recovery_count=j.operator_recovery_count+1,updated_at=v_now
   where j.job_id=v_job.job_id;
  return jsonb_build_object('schemaVersion',1,'queueKind','verifier','jobId',v_job.job_id,
    'state','queued','recoveryEventId',v_event.recovery_event_id,
    'recoveryOrdinal',v_event.recovery_ordinal,'recoveredAtUtc',v_event.occurred_at);
end
$$;

create function private.recover_evaluation_verifier_bootstrap_job_v1(
  p_job_id uuid,p_expected_failure_code text,p_reason_code text,p_reference text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.evaluation_verifier_bootstrap_jobs%rowtype;
  v_event private.evaluation_verifier_job_recovery_events%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_registry_operator','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_job_id is null or p_expected_failure_code is null
     or p_expected_failure_code not in ('BOOTSTRAP_SOURCE_UNAVAILABLE','BOOTSTRAP_SOURCE_INVALID',
       'BOOTSTRAP_CANDIDATE_UNAVAILABLE','BOOTSTRAP_POLICY_UNAVAILABLE','BOOTSTRAP_POLICY_INVALID',
       'BOOTSTRAP_SEED_UNAVAILABLE','BOOTSTRAP_PERSISTENCE_UNAVAILABLE','BOOTSTRAP_ACK_INVALID')
     or p_reason_code is null or p_reason_code not in (
       'RECOVERED_DEPENDENCY','SOURCE_CORRECTED','POLICY_CORRECTED','OTHER_REVIEWED')
     or p_reference is null or p_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,95}$' then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_RECOVERY_DENIED' using errcode = '42501';
  end if;
  select * into v_job from private.evaluation_verifier_bootstrap_jobs j where j.job_id=p_job_id for update;
  if not found or v_job.state<>'dead_letter'
     or v_job.last_failure_code is distinct from p_expected_failure_code then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_RECOVERY_STATE_MISMATCH' using errcode = '23514';
  end if;
  if v_job.operator_recovery_count>=3 then
    raise exception 'EVALUATION_VERIFIER_BOOTSTRAP_RECOVERY_LIMIT' using errcode = '23514';
  end if;
  insert into private.evaluation_verifier_job_recovery_events(
    queue_kind,bootstrap_job_id,actor_login,reason_code,reference,previous_failure_code,
    previous_attempt_count,recovery_ordinal,occurred_at)
  values ('bootstrap',v_job.job_id,session_user::text,p_reason_code,p_reference,v_job.last_failure_code,
    v_job.attempt_count,v_job.operator_recovery_count+1,v_now) returning * into v_event;
  update private.evaluation_verifier_bootstrap_jobs j set state='queued',attempt_count=0,available_at=v_now,
    last_failure_code=null,operator_recovery_count=j.operator_recovery_count+1,updated_at=v_now
   where j.job_id=v_job.job_id;
  return jsonb_build_object('schemaVersion',1,'queueKind','bootstrap','jobId',v_job.job_id,
    'state','queued','recoveryEventId',v_event.recovery_event_id,
    'recoveryOrdinal',v_event.recovery_ordinal,'recoveredAtUtc',v_event.occurred_at);
end
$$;

create function private.list_evaluation_verifier_recovery_candidates_v1(p_queue_kind text,p_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_items jsonb;
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_registry_operator','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_queue_kind is null or p_queue_kind not in ('verifier','bootstrap')
     or p_limit is null or p_limit not between 1 and 50 then
    raise exception 'EVALUATION_VERIFIER_RECOVERY_READ_DENIED' using errcode = '42501';
  end if;
  if p_queue_kind='verifier' then
    select coalesce(jsonb_agg(item order by item->>'createdAtUtc',item->>'jobId'),'[]'::jsonb) into v_items
      from (select jsonb_build_object('schemaVersion',1,'queueKind','verifier','jobId',j.job_id,
        'workspaceId',j.workspace_id,'attemptId',j.attempt_id,'evaluationId',j.evaluation_id,
        'failureCode',j.last_failure_code,'attemptCount',j.attempt_count,
        'operatorRecoveryCount',j.operator_recovery_count,'recoveryAvailable',j.operator_recovery_count<3,
        'createdAtUtc',j.created_at,
        'updatedAtUtc',j.updated_at,
        'recoveryEvents',coalesce((select jsonb_agg(jsonb_build_object(
          'recoveryEventId',e.recovery_event_id,'actorLogin',e.actor_login,'reasonCode',e.reason_code,
          'reference',e.reference,'occurredAtUtc',e.occurred_at) order by e.recovery_ordinal)
          from private.evaluation_verifier_job_recovery_events e where e.verifier_job_id=j.job_id),'[]'::jsonb)) as item
        from private.evaluation_verifier_jobs j where j.state='failed'
        order by j.updated_at,j.job_id limit p_limit) selected;
  else
    select coalesce(jsonb_agg(item order by item->>'createdAtUtc',item->>'jobId'),'[]'::jsonb) into v_items
      from (select jsonb_build_object('schemaVersion',1,'queueKind','bootstrap','jobId',j.job_id,
        'workspaceId',j.workspace_id,'attemptId',j.attempt_id,'failureCode',j.last_failure_code,
        'attemptCount',j.attempt_count,'operatorRecoveryCount',j.operator_recovery_count,
        'recoveryAvailable',j.operator_recovery_count<3,
        'createdAtUtc',j.created_at,'updatedAtUtc',j.updated_at,
        'recoveryEvents',coalesce((select jsonb_agg(jsonb_build_object(
          'recoveryEventId',e.recovery_event_id,'actorLogin',e.actor_login,'reasonCode',e.reason_code,
          'reference',e.reference,'occurredAtUtc',e.occurred_at) order by e.recovery_ordinal)
          from private.evaluation_verifier_job_recovery_events e where e.bootstrap_job_id=j.job_id),'[]'::jsonb)) as item
        from private.evaluation_verifier_bootstrap_jobs j where j.state='dead_letter'
        order by j.updated_at,j.job_id limit p_limit) selected;
  end if;
  return jsonb_build_object('schemaVersion',1,'queueKind',p_queue_kind,'items',v_items);
end
$$;

alter function private.reject_evaluation_verifier_recovery_event_mutation_v1() owner to noitra_rpc_owner;
alter function private.recover_evaluation_verifier_job_v1(uuid,text,text,text) owner to noitra_rpc_owner;
alter function private.recover_evaluation_verifier_bootstrap_job_v1(uuid,text,text,text) owner to noitra_rpc_owner;
alter function private.list_evaluation_verifier_recovery_candidates_v1(text,integer) owner to noitra_rpc_owner;
revoke all on function private.reject_evaluation_verifier_recovery_event_mutation_v1(),
  private.recover_evaluation_verifier_job_v1(uuid,text,text,text),
  private.recover_evaluation_verifier_bootstrap_job_v1(uuid,text,text,text),
  private.list_evaluation_verifier_recovery_candidates_v1(text,integer)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier,noitra_registry_operator;
grant execute on function private.recover_evaluation_verifier_job_v1(uuid,text,text,text),
  private.recover_evaluation_verifier_bootstrap_job_v1(uuid,text,text,text),
  private.list_evaluation_verifier_recovery_candidates_v1(text,integer) to noitra_registry_operator;

reset role;
commit;
