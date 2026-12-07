-- Append digest-bound, content-free provider telemetry in bounded batches.
-- Provider text and remote request IDs are never accepted by this RPC.

begin;
grant execute on function private.reject_append_only_change() to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.valid_execution_provider_observation_metadata_v1(p_metadata jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
  return (
  select case
    when jsonb_typeof(p_metadata) <> 'object'
      or p_metadata - array['schemaVersion','attemptId','sequence','observedAtUtc','frame','digest']::text[] <> '{}'::jsonb
      or p_metadata ?& array['schemaVersion','attemptId','sequence','observedAtUtc','frame','digest'] is not true
      or p_metadata->>'schemaVersion' <> '1'
      or p_metadata->>'attemptId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      or p_metadata->>'sequence' !~ '^[1-9][0-9]{0,9}$'
      or (p_metadata->>'sequence')::numeric > 2147483647
      or p_metadata->>'observedAtUtc' is null
      or p_metadata->>'digest' !~ '^[0-9a-f]{64}$'
      or jsonb_typeof(p_metadata->'frame') <> 'object'
      or (p_metadata->'frame') ?| array['text','content','remoteRequestId','prompt','requestPayload','credential','apiKey','secret']
      then false
    when p_metadata#>>'{frame,kind}' = 'opened' then
      (p_metadata->'frame') - array['kind','observedModelDigest']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','observedModelDigest']
      and (p_metadata#>>'{frame,observedModelDigest}' is null
        or p_metadata#>>'{frame,observedModelDigest}' ~ '^[0-9a-f]{64}$')
    when p_metadata#>>'{frame,kind}' = 'delta' then
      (p_metadata->'frame') - array['kind','itemId','index','textByteLength']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','itemId','index','textByteLength']
      and p_metadata#>>'{frame,itemId}' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
      and p_metadata#>>'{frame,index}' ~ '^(0|[1-9][0-9]{0,3})$'
      and (p_metadata#>>'{frame,index}')::integer <= 1023
      and p_metadata#>>'{frame,textByteLength}' ~ '^(0|[1-9][0-9]{0,4})$'
      and (p_metadata#>>'{frame,textByteLength}')::integer <= 65536
    when p_metadata#>>'{frame,kind}' = 'usage' then
      (p_metadata->'frame') - array['kind','categories','aggregation']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','categories','aggregation']
      and jsonb_typeof(p_metadata#>'{frame,categories}') = 'array'
      and jsonb_array_length(p_metadata#>'{frame,categories}') <= 64
      and p_metadata#>>'{frame,aggregation}' in ('delta','snapshot','final')
      and not exists (
        select 1 from jsonb_array_elements(p_metadata#>'{frame,categories}') x(value)
         where jsonb_typeof(x.value) <> 'object'
            or x.value - array['observationKey','providerCategory','canonicalCategory','unit','scope','amount','sequence']::text[] <> '{}'::jsonb
            or x.value ?& array['observationKey','providerCategory','canonicalCategory','unit','scope','amount','sequence'] is not true
            or x.value->>'observationKey' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or length(x.value->>'providerCategory') not between 1 and 128
            or x.value->>'canonicalCategory' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or x.value->>'scope' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or x.value->>'unit' not in ('token','image','audio_millisecond','request','byte','millisecond','accelerator_millisecond','usd_microunit')
            or x.value->>'amount' !~ '^(0|[1-9][0-9]{0,23})$'
            or x.value->>'sequence' !~ '^[1-9][0-9]{0,9}$'
            or (x.value->>'sequence')::numeric > 2147483647
      )
    when p_metadata#>>'{frame,kind}' = 'terminal' then
      (p_metadata->'frame') - array['kind','finish','observedModelDigest']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','finish','observedModelDigest']
      and p_metadata#>>'{frame,finish}' in ('complete','length','refusal','tool_request','cancelled','error')
      and (p_metadata#>>'{frame,observedModelDigest}' is null
        or p_metadata#>>'{frame,observedModelDigest}' ~ '^[0-9a-f]{64}$')
    when p_metadata#>>'{frame,kind}' = 'fault' then
      (p_metadata->'frame') - array['kind','code','retryClass']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','code','retryClass']
      and p_metadata#>>'{frame,code}' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
      and p_metadata#>>'{frame,retryClass}' in ('never','known_not_sent','ambiguous')
    else false
  end
  );
exception when others then
  return false;
end
$$;

create table private.execution_attempt_observations (
  workspace_id uuid not null,
  attempt_id uuid not null,
  observation_seq integer not null check (observation_seq > 0),
  frame_kind text not null check (frame_kind in ('opened','delta','usage','terminal','fault')),
  observed_at timestamptz not null,
  metadata jsonb not null check (octet_length(convert_to(metadata::text,'UTF8')) <= 65536),
  metadata_digest text not null check (metadata_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,attempt_id,observation_seq),
  foreign key (workspace_id,attempt_id)
    references private.execution_attempts(workspace_id,attempt_id) on delete restrict,
  check (metadata->>'attemptId' = attempt_id::text
    and metadata->>'sequence' = observation_seq::text
    and metadata->>'digest' = metadata_digest
    and metadata#>>'{frame,kind}' = frame_kind
    and private.valid_execution_provider_observation_metadata_v1(metadata))
);
create index execution_attempt_observations_created
  on private.execution_attempt_observations(workspace_id,attempt_id,created_at,observation_seq);
create trigger execution_attempt_observations_append_only
  before update or delete on private.execution_attempt_observations
  for each row execute function private.reject_append_only_change();
alter table private.execution_attempt_observations enable row level security;
revoke all on private.execution_attempt_observations from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert on private.execution_attempt_observations to noitra_rpc_owner;
grant select,update on private.execution_attempts to noitra_rpc_owner;
grant select on private.execution_send_permits,private.execution_node_jobs to noitra_rpc_owner;
grant insert,select on private.execution_attempt_events to noitra_rpc_owner;
grant select on public.runs,public.run_lanes,public.jobs,public.workspaces,public.memberships,
  public.route_binding_invalidation_events to noitra_rpc_owner;

create function private.append_execution_attempt_observations(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_items jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_item jsonb;
  v_receipt jsonb;
  v_body bytea;
  v_seq integer;
  v_last_seq integer;
  v_new_count integer := 0;
  v_replayed boolean := false;
  v_seen integer[] := array[]::integer[];
  v_content_state text;
  v_now timestamptz;
  v_event_seq integer;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'INVALID_EXECUTION_OBSERVATION_BATCH' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_items) not between 1 and 32 then
    raise exception 'INVALID_EXECUTION_OBSERVATION_BATCH' using errcode = 'P0001';
  end if;

  select * into v_job from private.execution_node_jobs j
   where j.workspace_id = p_workspace_id and j.execution_job_id = p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_lease_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  select * into v_attempt from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id for update;
  if not found or v_attempt.run_id <> v_job.run_id or v_attempt.lane_id <> v_job.lane_id
     or v_attempt.route_binding_id <> v_job.route_binding_id
     or v_attempt.stage_generation <> v_job.stage_generation or v_attempt.node_id <> v_job.node_id
     or v_attempt.worker_id <> p_worker or v_attempt.lease_fence <> p_lease_fence
     or v_attempt.dispatch_state not in ('send_permitted','acceptance_observed')
     or v_attempt.settlement_state not in ('reserved','estimated','pending')
     or v_attempt.deadline_at <= clock_timestamp()
     or not exists (select 1 from private.execution_send_permits p
       where p.workspace_id = p_workspace_id and p.attempt_id = p_attempt_id
         and p.worker_id = p_worker and p.lease_fence = p_lease_fence
         and p.request_proof_digest = v_attempt.request_proof_digest and p.state = 'consumed')
     or not exists (
       select 1 from public.runs r
       join public.run_lanes l on l.workspace_id = r.workspace_id and l.run_id = r.id
       join public.jobs q on q.workspace_id = l.workspace_id and q.run_id = l.run_id and q.lane_id = l.id
       join public.workspaces w on w.id = r.workspace_id and w.state = 'active'
       join public.memberships m on m.workspace_id = r.workspace_id and m.user_id = r.user_id and m.state = 'active'
       where r.workspace_id = p_workspace_id and r.id = v_job.run_id and r.status in ('queued','running')
         and l.id = v_job.lane_id and l.status in ('queued','running')
         and q.state = 'ready' and q.gate_state = 'execution')
     or exists (select 1 from public.route_binding_invalidation_events x
       where x.workspace_id = p_workspace_id and x.route_binding_id = v_job.route_binding_id
         and x.run_id = v_job.run_id and x.lane_id = v_job.lane_id
         and x.stage_generation = v_job.stage_generation) then
    raise exception 'EXECUTION_OBSERVATION_AUTHORITY_REVOKED' using errcode = 'P0001';
  end if;

  select coalesce(max(o.observation_seq),0) into v_last_seq
    from private.execution_attempt_observations o
   where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id;
  v_content_state := v_attempt.content_state;

  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'EXECUTION_OBSERVATION_METADATA_INVALID' using errcode = '23514';
    end if;
    if v_item - array['receipt','canonicalBodyBase64']::text[] <> '{}'::jsonb
       or v_item ?& array['receipt','canonicalBodyBase64'] is not true
       or jsonb_typeof(v_item->'receipt') <> 'object'
       or v_item->>'canonicalBodyBase64' !~ '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$' then
      raise exception 'EXECUTION_OBSERVATION_METADATA_INVALID' using errcode = '23514';
    end if;
    v_receipt := v_item->'receipt';
    if v_receipt->>'attemptId' <> p_attempt_id::text
       or private.valid_execution_provider_observation_metadata_v1(v_receipt) is not true then
      raise exception 'EXECUTION_OBSERVATION_METADATA_INVALID' using errcode = '23514';
    end if;
    v_seq := (v_receipt->>'sequence')::integer;
    if v_seq = any(v_seen) then raise exception 'EXECUTION_OBSERVATION_SEQUENCE_DUPLICATE' using errcode = '23514'; end if;
    v_seen := array_append(v_seen,v_seq);
    v_body := decode(v_item->>'canonicalBodyBase64','base64');
    if octet_length(v_body) not between 1 and 65536
       or convert_from(v_body,'UTF8')::jsonb is distinct from v_receipt - 'digest'
       or encode(extensions.digest(v_body,'sha256'),'hex') <> v_receipt->>'digest' then
      raise exception 'EXECUTION_OBSERVATION_DIGEST_INVALID' using errcode = '23514';
    end if;

    if v_seq <= v_last_seq then
      if not exists (select 1 from private.execution_attempt_observations o
        where o.workspace_id = p_workspace_id and o.attempt_id = p_attempt_id
          and o.observation_seq = v_seq and o.metadata_digest = v_receipt->>'digest'
          and o.metadata = v_receipt) then
        raise exception 'EXECUTION_OBSERVATION_REPLAY_MISMATCH' using errcode = '23514';
      end if;
      v_replayed := true;
      continue;
    end if;
    if v_seq <> v_last_seq + 1 then raise exception 'EXECUTION_OBSERVATION_SEQUENCE_GAP' using errcode = '23514'; end if;

    insert into private.execution_attempt_observations(
      workspace_id,attempt_id,observation_seq,frame_kind,observed_at,metadata,metadata_digest
    ) values (
      p_workspace_id,p_attempt_id,v_seq,v_receipt#>>'{frame,kind}',
      (v_receipt->>'observedAtUtc')::timestamptz,v_receipt,v_receipt->>'digest'
    );
    v_last_seq := v_seq;
    v_new_count := v_new_count + 1;
    if v_receipt#>>'{frame,kind}' = 'delta' and v_content_state = 'none' then
      v_content_state := 'buffering';
    end if;
  end loop;

  if v_new_count > 0 and (v_attempt.dispatch_state = 'send_permitted' or v_content_state <> v_attempt.content_state) then
    v_now := clock_timestamp();
    update private.execution_attempts a set
      dispatch_state = 'acceptance_observed', content_state = v_content_state, updated_at = v_now
     where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id;
    select coalesce(max(e.event_seq),0) + 1 into v_event_seq
      from private.execution_attempt_events e where e.workspace_id = p_workspace_id and e.attempt_id = p_attempt_id;
    insert into private.execution_attempt_events(
      workspace_id,attempt_id,event_seq,event_type,dispatch_state,content_state,settlement_state
    ) values (p_workspace_id,p_attempt_id,v_event_seq,'acceptance_observed','acceptance_observed',v_content_state,v_attempt.settlement_state);
  end if;

  return jsonb_build_object('schemaVersion',1,'attemptId',p_attempt_id,
    'lastSequence',v_last_seq,'acceptedCount',v_new_count,'replayed',v_replayed and v_new_count = 0);
end
$$;

alter function private.valid_execution_provider_observation_metadata_v1(jsonb) owner to noitra_rpc_owner;
alter function private.append_execution_attempt_observations(uuid,uuid,uuid,bigint,uuid,jsonb) owner to noitra_rpc_owner;
revoke all on function private.valid_execution_provider_observation_metadata_v1(jsonb)
  from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.append_execution_attempt_observations(uuid,uuid,uuid,bigint,uuid,jsonb)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.append_execution_attempt_observations(uuid,uuid,uuid,bigint,uuid,jsonb)
  to noitra_worker;

reset role;
commit;
