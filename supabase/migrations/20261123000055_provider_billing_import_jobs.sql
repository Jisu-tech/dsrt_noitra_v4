-- Operator-authorized, bounded billing report jobs. Jobs carry the exact
-- account/provider/date scope; workers cannot choose a new scope while claiming.
begin;

set local role noitra_rpc_owner;

create table private.provider_billing_import_jobs (
  import_id uuid primary key,
  provider text not null check (provider in ('openai','anthropic')),
  source text not null check (source in ('openai_admin_costs_api','anthropic_usage_cost_analytics_api')),
  billing_account_ref text not null check (length(billing_account_ref) between 1 and 256
    and billing_account_ref !~ '[[:cntrl:]]'),
  query_start timestamptz not null,
  query_end timestamptz not null,
  max_attempts integer not null check (max_attempts between 1 and 10),
  state text not null default 'queued' check (state in ('queued','leased','complete','incomplete')),
  attempts integer not null default 0 check (attempts between 0 and 10),
  available_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_fence bigint not null default 0 check (lease_fence between 0 and 9223372036854775807),
  lease_until timestamptz,
  failure_code text check (failure_code is null or failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_by text not null,
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  check (query_start < query_end),
  check (query_start = date_trunc('day',query_start at time zone 'UTC') at time zone 'UTC'
    and query_end = date_trunc('day',query_end at time zone 'UTC') at time zone 'UTC'),
  check ((provider='openai' and source='openai_admin_costs_api')
      or (provider='anthropic' and source='anthropic_usage_cost_analytics_api')),
  check ((state='queued' and lease_owner is null and lease_until is null and completed_at is null and failure_code is null)
      or (state='leased' and lease_owner is not null and lease_until is not null and completed_at is null and failure_code is null)
      or (state='complete' and lease_owner is null and lease_until is null and completed_at is not null and failure_code is null)
      or (state='incomplete' and lease_owner is null and lease_until is null and completed_at is not null and failure_code is not null))
);

create table private.provider_billing_import_job_events (
  event_id uuid primary key default gen_random_uuid(),
  import_id uuid not null references private.provider_billing_import_jobs(import_id) on delete restrict,
  worker_id uuid,
  lease_fence bigint,
  event_type text not null check (event_type in ('queued','claimed','renewed','deferred','completed','incomplete')),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  occurred_at timestamptz not null default clock_timestamp(),
  check ((event_type in ('claimed','renewed','deferred','completed','incomplete')
      and worker_id is not null and lease_fence is not null and lease_fence > 0)
    or (event_type='queued' and worker_id is null and lease_fence is null)),
  check ((event_type in ('deferred','incomplete') and reason_code is not null)
    or (event_type in ('queued','claimed','renewed','completed') and reason_code is null))
);
create index provider_billing_import_jobs_claim on private.provider_billing_import_jobs
  (available_at,created_at,import_id) where state='queued';
create index provider_billing_import_jobs_expired on private.provider_billing_import_jobs
  (lease_until,created_at,import_id) where state='leased';
create trigger provider_billing_import_job_events_append_only
  before update or delete on private.provider_billing_import_job_events
  for each row execute function private.reject_append_only_change();
alter table private.provider_billing_import_jobs enable row level security;
alter table private.provider_billing_import_job_events enable row level security;
revoke all on private.provider_billing_import_jobs,private.provider_billing_import_job_events
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert,update on private.provider_billing_import_jobs to noitra_rpc_owner;
grant select,insert on private.provider_billing_import_job_events to noitra_rpc_owner;

create function private.enqueue_provider_billing_import_job_v1(p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_provider text;
  v_source text;
  v_account text;
  v_start timestamptz;
  v_end timestamptz;
  v_attempts integer;
  v_inserted integer;
  v_job private.provider_billing_import_jobs%rowtype;
begin
  if jsonb_typeof(p_request) is distinct from 'object'
     or p_request - array['schemaVersion','importId','provider','source','billingAccountRef',
       'queryStartUtc','queryEndUtc','maxAttempts']::text[] <> '{}'::jsonb
     or p_request ?& array['schemaVersion','importId','provider','source','billingAccountRef',
       'queryStartUtc','queryEndUtc','maxAttempts'] is not true
     or jsonb_typeof(p_request->'schemaVersion') is distinct from 'number'
     or p_request->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_request->'maxAttempts') is distinct from 'number'
     or p_request->>'importId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_request->>'provider' not in ('openai','anthropic')
     or p_request->>'source' not in ('openai_admin_costs_api','anthropic_usage_cost_analytics_api')
     or p_request->>'billingAccountRef' is null
     or length(p_request->>'billingAccountRef') not between 1 and 256
     or p_request->>'billingAccountRef' ~ '[[:cntrl:]]'
     or p_request->>'maxAttempts' !~ '^(1|[2-9]|10)(\.0+)?$'
     or p_request->>'queryStartUtc' is null or p_request->>'queryEndUtc' is null then
    raise exception 'INVALID_PROVIDER_BILLING_IMPORT_JOB' using errcode = '22023';
  end if;
  if (p_request->>'provider'='openai' and p_request->>'source'<>'openai_admin_costs_api')
     or (p_request->>'provider'='anthropic' and p_request->>'source'<>'anthropic_usage_cost_analytics_api') then
    raise exception 'PROVIDER_BILLING_IMPORT_SOURCE_MISMATCH' using errcode = '22023';
  end if;
  v_id := (p_request->>'importId')::uuid;
  v_provider := p_request->>'provider';
  v_source := p_request->>'source';
  v_account := p_request->>'billingAccountRef';
  v_start := (p_request->>'queryStartUtc')::timestamptz;
  v_end := (p_request->>'queryEndUtc')::timestamptz;
  v_attempts := (p_request->>'maxAttempts')::integer;
  if v_start>=v_end or v_start<>date_trunc('day',v_start at time zone 'UTC') at time zone 'UTC'
     or v_end<>date_trunc('day',v_end at time zone 'UTC') at time zone 'UTC'
     or v_end-v_start>interval '366 days' then
    raise exception 'PROVIDER_BILLING_IMPORT_RANGE_INVALID' using errcode = '22023';
  end if;
  if not exists(select 1 from private.provider_billing_vault_credentials c
      join vault.decrypted_secrets s on s.id=c.vault_secret_id
     where c.provider=v_provider and c.billing_account_ref=v_account and c.state='active'
       and length(s.decrypted_secret) between 1 and 16384
       and s.decrypted_secret !~ '[[:space:][:cntrl:]]') then
    raise exception 'PROVIDER_BILLING_CREDENTIAL_UNAVAILABLE' using errcode = 'P0001';
  end if;
  insert into private.provider_billing_import_jobs(import_id,provider,source,billing_account_ref,
    query_start,query_end,max_attempts,created_by)
  values(v_id,v_provider,v_source,v_account,v_start,v_end,v_attempts,session_user)
  on conflict(import_id) do nothing;
  get diagnostics v_inserted=row_count;
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=v_id for update;
  if not found or v_job.provider<>v_provider or v_job.source<>v_source
     or v_job.billing_account_ref<>v_account or v_job.query_start<>v_start
     or v_job.query_end<>v_end or v_job.max_attempts<>v_attempts then
    raise exception 'PROVIDER_BILLING_IMPORT_JOB_IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;
  if v_inserted=1 then
    insert into private.provider_billing_import_job_events(import_id,event_type)
    values(v_id,'queued');
  end if;
  return jsonb_build_object('schemaVersion',1,'importId',v_id,'state',v_job.state,'replayed',v_inserted=0);
end
$$;

create function private.claim_provider_billing_import_job_v1(p_worker uuid,p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.provider_billing_import_jobs%rowtype;
  v_import private.provider_billing_imports%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_PROVIDER_BILLING_JOB_CLAIM' using errcode = '22023';
  end if;
  select * into v_job from private.provider_billing_import_jobs j
   where ((j.state='queued' and j.available_at<=v_now)
       or (j.state='leased' and j.lease_until<=v_now and j.attempts<j.max_attempts))
   order by case when j.state='queued' then j.available_at else j.lease_until end,j.created_at,j.import_id
   for update skip locked limit 1;
  if not found then
    select * into v_job from private.provider_billing_import_jobs j
     where j.state='leased' and j.lease_until<=v_now and j.attempts>=j.max_attempts
     order by j.lease_until,j.created_at,j.import_id for update skip locked limit 1;
    if not found then return null; end if;
    select * into v_import from private.provider_billing_imports i where i.import_id=v_job.import_id for update;
    if found and v_import.state='complete' then
      update private.provider_billing_import_jobs set state='complete',lease_owner=null,lease_until=null,
        completed_at=v_now where import_id=v_job.import_id;
      insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type)
      values(v_job.import_id,v_job.lease_owner,v_job.lease_fence,'completed');
    elsif found and v_import.state='incomplete' then
      update private.provider_billing_import_jobs set state='incomplete',lease_owner=null,lease_until=null,
        failure_code=v_import.failure_code,completed_at=v_now where import_id=v_job.import_id;
      insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type,reason_code)
      values(v_job.import_id,v_job.lease_owner,v_job.lease_fence,'incomplete',v_import.failure_code);
    else
      if found and v_import.state='receiving' then
        perform private.fail_provider_billing_import_v1(v_job.lease_owner,v_job.import_id,'WORKER_ATTEMPTS_EXHAUSTED');
      end if;
      update private.provider_billing_import_jobs set state='incomplete',lease_owner=null,lease_until=null,
        failure_code='WORKER_ATTEMPTS_EXHAUSTED',completed_at=v_now where import_id=v_job.import_id;
      insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type,reason_code)
      values(v_job.import_id,v_job.lease_owner,v_job.lease_fence,'incomplete','WORKER_ATTEMPTS_EXHAUSTED');
    end if;
    return null;
  end if;
  if v_job.lease_fence=9223372036854775807 then
    raise exception 'PROVIDER_BILLING_JOB_FENCE_EXHAUSTED' using errcode = '22003';
  end if;
  update private.provider_billing_import_jobs set state='leased',lease_owner=p_worker,
    lease_fence=lease_fence+1,lease_until=v_now+make_interval(secs=>p_lease_seconds),
    attempts=attempts+1 where import_id=v_job.import_id returning * into v_job;
  update private.provider_billing_imports set created_by_worker=p_worker
   where import_id=v_job.import_id and state='receiving';
  insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type)
  values(v_job.import_id,p_worker,v_job.lease_fence,'claimed');
  return jsonb_build_object('schemaVersion',1,'importId',v_job.import_id,
    'provider',v_job.provider,'source',v_job.source,'billingAccountRef',v_job.billing_account_ref,
    'queryStartUtc',to_char(v_job.query_start at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'queryEndUtc',to_char(v_job.query_end at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'leaseFence',v_job.lease_fence::text,'leaseUntilUtc',v_job.lease_until,
    'attempt',v_job.attempts,'maxAttempts',v_job.max_attempts);
end
$$;

create function private.renew_provider_billing_import_job_v1(
  p_worker uuid,p_import_id uuid,p_lease_fence bigint,p_lease_seconds integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.provider_billing_import_jobs%rowtype; v_now timestamptz:=clock_timestamp();
begin
  if p_worker is null or p_import_id is null or p_lease_fence is null
     or p_lease_fence<1 or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_PROVIDER_BILLING_JOB_RENEWAL' using errcode = '22023';
  end if;
  update private.provider_billing_import_jobs set lease_until=v_now+make_interval(secs=>p_lease_seconds)
   where import_id=p_import_id and state='leased' and lease_owner=p_worker
     and lease_fence=p_lease_fence and lease_until>v_now returning * into v_job;
  if not found then raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type)
  values(p_import_id,p_worker,p_lease_fence,'renewed');
  return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'leaseFence',p_lease_fence::text,
    'leaseUntilUtc',v_job.lease_until);
end
$$;

create function private.finish_provider_billing_import_job_v1(
  p_worker uuid,p_import_id uuid,p_lease_fence bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.provider_billing_import_jobs%rowtype; v_import private.provider_billing_imports%rowtype;
begin
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=p_import_id for update;
  if not found then raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  if v_job.state in ('complete','incomplete') and v_job.lease_fence=p_lease_fence
     and exists(select 1 from private.provider_billing_import_job_events e where e.import_id=p_import_id
       and e.worker_id=p_worker and e.lease_fence=p_lease_fence
       and e.event_type=case when v_job.state='complete' then 'completed' else 'incomplete' end) then
    return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'state',v_job.state);
  end if;
  if v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.lease_fence<>p_lease_fence
     or v_job.lease_until<=clock_timestamp() then
    raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_import from private.provider_billing_imports i where i.import_id=p_import_id;
  if not found or v_import.state not in ('complete','incomplete') then
    raise exception 'PROVIDER_BILLING_IMPORT_NOT_TERMINAL' using errcode = '23514';
  end if;
  update private.provider_billing_import_jobs set state=v_import.state,lease_owner=null,lease_until=null,
    failure_code=v_import.failure_code,completed_at=clock_timestamp() where import_id=p_import_id returning * into v_job;
  insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type,reason_code)
  values(p_import_id,p_worker,p_lease_fence,
    case when v_import.state='complete' then 'completed' else 'incomplete' end,v_import.failure_code);
  return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'state',v_job.state);
end
$$;

create function private.defer_provider_billing_import_job_v1(
  p_worker uuid,p_import_id uuid,p_lease_fence bigint,p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.provider_billing_import_jobs%rowtype;
  v_import private.provider_billing_imports%rowtype;
  v_now timestamptz:=clock_timestamp();
begin
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=p_import_id for update;
  if not found then raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  if p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_PROVIDER_BILLING_DEFER_REASON' using errcode = '22023';
  end if;
  if v_job.lease_fence=p_lease_fence and v_job.state='queued'
     and exists(select 1 from private.provider_billing_import_job_events e where e.import_id=p_import_id
       and e.worker_id=p_worker and e.lease_fence=p_lease_fence and e.event_type='deferred'
       and e.reason_code=p_reason_code) then
    return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'state',v_job.state,
      'availableAtUtc',v_job.available_at,'failureCode',v_job.failure_code);
  end if;
  if v_job.lease_fence=p_lease_fence and v_job.state in ('complete','incomplete')
     and exists(select 1 from private.provider_billing_import_job_events e where e.import_id=p_import_id
       and e.worker_id=p_worker and e.lease_fence=p_lease_fence
       and e.event_type=case when v_job.state='complete' then 'completed' else 'incomplete' end) then
    return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'state',v_job.state,
      'availableAtUtc',v_job.available_at,'failureCode',v_job.failure_code);
  end if;
  if v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.lease_fence<>p_lease_fence
     or v_job.lease_until<=v_now then
    raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_import from private.provider_billing_imports i where i.import_id=p_import_id for update;
  if found and v_import.state='complete' then
    update private.provider_billing_import_jobs set state='complete',lease_owner=null,lease_until=null,
      failure_code=null,completed_at=v_now where import_id=p_import_id returning * into v_job;
    insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type)
    values(p_import_id,p_worker,p_lease_fence,'completed');
    return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'state',v_job.state,
      'availableAtUtc',v_job.available_at,'failureCode',v_job.failure_code);
  elsif found and v_import.state='incomplete' then
    update private.provider_billing_import_jobs set state='incomplete',lease_owner=null,lease_until=null,
      failure_code=v_import.failure_code,completed_at=v_now where import_id=p_import_id returning * into v_job;
    insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type,reason_code)
    values(p_import_id,p_worker,p_lease_fence,'incomplete',v_import.failure_code);
    return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'state',v_job.state,
      'availableAtUtc',v_job.available_at,'failureCode',v_job.failure_code);
  end if;
  if v_job.attempts>=v_job.max_attempts then
    if found and v_import.state='receiving' then
      perform private.fail_provider_billing_import_v1(p_worker,p_import_id,'WORKER_ATTEMPTS_EXHAUSTED');
    end if;
    update private.provider_billing_import_jobs set state='incomplete',lease_owner=null,lease_until=null,
      failure_code='WORKER_ATTEMPTS_EXHAUSTED',completed_at=v_now where import_id=p_import_id returning * into v_job;
    insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type,reason_code)
    values(p_import_id,p_worker,p_lease_fence,'incomplete','WORKER_ATTEMPTS_EXHAUSTED');
  else
    update private.provider_billing_import_jobs set state='queued',lease_owner=null,lease_until=null,
      available_at=v_now+make_interval(secs=>least(900,5*(2^(attempts-1))::integer))
     where import_id=p_import_id returning * into v_job;
    insert into private.provider_billing_import_job_events(import_id,worker_id,lease_fence,event_type,reason_code)
    values(p_import_id,p_worker,p_lease_fence,'deferred',p_reason_code);
  end if;
  return jsonb_build_object('schemaVersion',1,'importId',p_import_id,'state',v_job.state,
    'availableAtUtc',v_job.available_at,'failureCode',v_job.failure_code);
end
$$;

drop function private.resolve_provider_billing_vault_credential_v1(uuid,uuid);
create function private.resolve_provider_billing_vault_credential_v1(p_worker uuid,p_import_id uuid,p_lease_fence bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.provider_billing_import_jobs%rowtype;
  v_import private.provider_billing_imports%rowtype;
  v_credential private.provider_billing_vault_credentials%rowtype;
  v_secret text;
begin
  if p_worker is null or p_import_id is null or p_lease_fence is null or p_lease_fence<1 then
    raise exception 'INVALID_PROVIDER_BILLING_CREDENTIAL_SCOPE' using errcode = '22023';
  end if;
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=p_import_id
   and j.state='leased' and j.lease_owner=p_worker and j.lease_fence=p_lease_fence
   and j.lease_until>clock_timestamp() for share;
  if not found then raise exception 'PROVIDER_BILLING_IMPORT_NOT_AUTHORIZED' using errcode = 'P0001'; end if;
  select * into v_import from private.provider_billing_imports i where i.import_id=p_import_id and i.state='receiving';
  if not found then raise exception 'PROVIDER_BILLING_IMPORT_NOT_AUTHORIZED' using errcode = 'P0001'; end if;
  select * into v_credential from private.provider_billing_vault_credentials c
   where c.provider=v_import.provider and c.billing_account_ref=v_import.billing_account_ref and c.state='active'
   for share;
  if not found then raise exception 'PROVIDER_BILLING_CREDENTIAL_UNAVAILABLE' using errcode = 'P0001'; end if;
  select s.decrypted_secret into v_secret from vault.decrypted_secrets s where s.id=v_credential.vault_secret_id;
  if not found or v_secret is null or length(v_secret) not between 1 and 16384
     or v_secret ~ '[[:space:][:cntrl:]]' then
    raise exception 'PROVIDER_BILLING_CREDENTIAL_UNAVAILABLE' using errcode = 'P0001';
  end if;
  insert into private.provider_billing_vault_credential_resolutions(
    import_id,worker_id,provider,billing_account_ref,credential_epoch)
  values(p_import_id,p_worker,v_import.provider,v_import.billing_account_ref,v_credential.credential_epoch);
  return jsonb_build_object('schemaVersion',1,'provider',v_import.provider,
    'billingAccountRef',v_import.billing_account_ref,'organizationId',v_credential.organization_id,
    'credentialEpoch',v_credential.credential_epoch::text,'bearerToken',v_secret);
end
$$;

create function private.begin_provider_billing_import_job_v1(
  p_worker uuid,p_import_id uuid,p_lease_fence bigint,p_request jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.provider_billing_import_jobs%rowtype; v_import private.provider_billing_imports%rowtype; v_receipt jsonb;
begin
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=p_import_id
   and j.state='leased' and j.lease_owner=p_worker and j.lease_fence=p_lease_fence
   and j.lease_until>clock_timestamp() for share;
  if not found then raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  if p_request->>'importId' is distinct from p_import_id::text then
    raise exception 'PROVIDER_BILLING_JOB_SCOPE_MISMATCH' using errcode = '23514';
  end if;
  v_receipt:=private.begin_provider_billing_import_v1(p_worker,p_request);
  select * into v_import from private.provider_billing_imports i where i.import_id=p_import_id;
  if not found or v_import.provider<>v_job.provider or v_import.source<>v_job.source
     or v_import.billing_account_ref<>v_job.billing_account_ref
     or v_import.query_start<>v_job.query_start or v_import.query_end<>v_job.query_end then
    raise exception 'PROVIDER_BILLING_JOB_SCOPE_MISMATCH' using errcode = '23514';
  end if;
  return v_receipt;
end
$$;

create function private.append_provider_billing_import_job_page_v1(
  p_worker uuid,p_import_id uuid,p_lease_fence bigint,p_page jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.provider_billing_import_jobs%rowtype;
begin
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=p_import_id
   and j.state='leased' and j.lease_owner=p_worker and j.lease_fence=p_lease_fence
   and j.lease_until>clock_timestamp() for share;
  if not found then raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  if p_page->>'importId' is distinct from p_import_id::text then
    raise exception 'PROVIDER_BILLING_JOB_SCOPE_MISMATCH' using errcode = '23514';
  end if;
  return private.append_provider_billing_import_page_v1(p_worker,p_import_id,p_page);
end
$$;

create function private.complete_provider_billing_import_job_page_v1(
  p_worker uuid,p_import_id uuid,p_lease_fence bigint,p_page_count integer,p_row_count bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.provider_billing_import_jobs%rowtype;
begin
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=p_import_id
   and j.state='leased' and j.lease_owner=p_worker and j.lease_fence=p_lease_fence
   and j.lease_until>clock_timestamp() for share;
  if not found then raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  return private.complete_provider_billing_import_v1(p_worker,p_import_id,p_page_count,p_row_count);
end
$$;

create function private.fail_provider_billing_import_job_page_v1(
  p_worker uuid,p_import_id uuid,p_lease_fence bigint,p_reason_code text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job private.provider_billing_import_jobs%rowtype;
begin
  select * into v_job from private.provider_billing_import_jobs j where j.import_id=p_import_id
   and j.state='leased' and j.lease_owner=p_worker and j.lease_fence=p_lease_fence
   and j.lease_until>clock_timestamp() for share;
  if not found then raise exception 'PROVIDER_BILLING_JOB_LEASE_LOST' using errcode = 'P0001'; end if;
  return private.fail_provider_billing_import_v1(p_worker,p_import_id,p_reason_code);
end
$$;

revoke all on function private.begin_provider_billing_import_v1(uuid,jsonb),
  private.append_provider_billing_import_page_v1(uuid,uuid,jsonb),
  private.complete_provider_billing_import_v1(uuid,uuid,integer,bigint),
  private.fail_provider_billing_import_v1(uuid,uuid,text),
  private.resolve_provider_billing_vault_credential_v1(uuid,uuid,bigint),
  private.claim_provider_billing_import_job_v1(uuid,integer),
  private.renew_provider_billing_import_job_v1(uuid,uuid,bigint,integer),
  private.finish_provider_billing_import_job_v1(uuid,uuid,bigint),
  private.defer_provider_billing_import_job_v1(uuid,uuid,bigint,text),
  private.enqueue_provider_billing_import_job_v1(jsonb),
  private.begin_provider_billing_import_job_v1(uuid,uuid,bigint,jsonb),
  private.append_provider_billing_import_job_page_v1(uuid,uuid,bigint,jsonb),
  private.complete_provider_billing_import_job_page_v1(uuid,uuid,bigint,integer,bigint),
  private.fail_provider_billing_import_job_page_v1(uuid,uuid,bigint,text)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.enqueue_provider_billing_import_job_v1(jsonb) to noitra_registry_operator;
grant execute on function private.claim_provider_billing_import_job_v1(uuid,integer),
  private.renew_provider_billing_import_job_v1(uuid,uuid,bigint,integer),
  private.finish_provider_billing_import_job_v1(uuid,uuid,bigint),
  private.defer_provider_billing_import_job_v1(uuid,uuid,bigint,text),
  private.resolve_provider_billing_vault_credential_v1(uuid,uuid,bigint),
  private.begin_provider_billing_import_job_v1(uuid,uuid,bigint,jsonb),
  private.append_provider_billing_import_job_page_v1(uuid,uuid,bigint,jsonb),
  private.complete_provider_billing_import_job_page_v1(uuid,uuid,bigint,integer,bigint),
  private.fail_provider_billing_import_job_page_v1(uuid,uuid,bigint,text) to noitra_worker;

reset role;
commit;
