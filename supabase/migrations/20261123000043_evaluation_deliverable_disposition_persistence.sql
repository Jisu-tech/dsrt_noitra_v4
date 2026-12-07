-- Persist the worker-derived per-deliverable outcome manifest against its exact sources.
begin;

grant select on private.evaluation_assessment_records, private.execution_attempts to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.evaluation_deliverable_disposition_records (
  workspace_id uuid not null,
  evaluation_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  attempt_id uuid not null,
  plan_digest text not null check (plan_digest ~ '^[0-9a-f]{64}$'),
  assessment_digest text not null check (assessment_digest ~ '^[0-9a-f]{64}$'),
  manifest_digest text not null check (manifest_digest ~ '^[0-9a-f]{64}$'),
  manifest_body jsonb not null check (jsonb_typeof(manifest_body) = 'object'
    and octet_length(convert_to(manifest_body::text, 'UTF8')) <= 262144),
  canonical_manifest_body bytea not null check (octet_length(canonical_manifest_body) between 1 and 262144),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, evaluation_id),
  foreign key (workspace_id, run_id, lane_id, stage_generation, evaluation_id)
    references private.evaluation_assessment_records(workspace_id, run_id, lane_id, stage_generation, evaluation_id) on delete restrict,
  foreign key (workspace_id, attempt_id) references private.execution_attempts(workspace_id, attempt_id) on delete restrict,
  check (convert_from(canonical_manifest_body, 'UTF8')::jsonb = manifest_body),
  check (encode(extensions.digest(canonical_manifest_body, 'sha256'), 'hex') = manifest_digest),
  check (manifest_body - array['schemaVersion','interpretation','planDigest','assessmentDigest','deliverables']::text[] = '{}'::jsonb
    and manifest_body ?& array['schemaVersion','interpretation','planDigest','assessmentDigest','deliverables']
    and manifest_body->>'schemaVersion' = '1'
    and manifest_body->>'interpretation' = 'plan_gate_receipt_join_only'
    and manifest_body->>'planDigest' = plan_digest
    and manifest_body->>'assessmentDigest' = assessment_digest
    and case when jsonb_typeof(manifest_body->'deliverables') = 'array'
      then jsonb_array_length(manifest_body->'deliverables') between 1 and 128 else false end)
);

alter table private.evaluation_deliverable_disposition_records enable row level security;
revoke all on private.evaluation_deliverable_disposition_records from public,anon,authenticated,noitra_web,noitra_worker;
create trigger evaluation_deliverable_dispositions_append_only before update or delete
  on private.evaluation_deliverable_disposition_records for each row execute function private.reject_append_only_change();

create function private.persist_evaluation_deliverable_disposition_v1(
  p_workspace_id uuid,
  p_attempt_id uuid,
  p_evaluation_id uuid,
  p_manifest jsonb,
  p_canonical_manifest_body bytea
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_source jsonb;
  v_body jsonb;
  v_digest text;
  v_existing private.evaluation_deliverable_disposition_records%rowtype;
  v_run_id uuid;
  v_lane_id uuid;
  v_generation bigint;
begin
  if p_workspace_id is null or p_attempt_id is null or p_evaluation_id is null
     or p_manifest is null or p_canonical_manifest_body is null
     or jsonb_typeof(p_manifest) is distinct from 'object'
     or p_manifest - array['schemaVersion','body','digest']::text[] <> '{}'::jsonb
     or not (p_manifest ?& array['schemaVersion','body','digest'])
     or p_manifest->>'schemaVersion' <> '1'
     or jsonb_typeof(p_manifest->'body') is distinct from 'object'
     or octet_length(p_canonical_manifest_body) not between 1 and 262144 then
    raise exception 'INVALID_DELIVERABLE_DISPOSITION' using errcode = 'P0001';
  end if;
  v_body := p_manifest->'body';
  v_digest := encode(extensions.digest(p_canonical_manifest_body, 'sha256'), 'hex');
  if convert_from(p_canonical_manifest_body, 'UTF8')::jsonb is distinct from v_body
     or p_manifest->>'digest' is distinct from v_digest
     or v_body->>'schemaVersion' <> '1'
     or v_body->>'interpretation' <> 'plan_gate_receipt_join_only'
     or jsonb_typeof(v_body->'deliverables') is distinct from 'array'
     or jsonb_array_length(v_body->'deliverables') not between 1 and 128 then
    raise exception 'DELIVERABLE_DISPOSITION_DIGEST_INVALID' using errcode = '23514';
  end if;

  v_source := private.read_evaluation_deliverable_sources_v1(p_workspace_id,p_attempt_id,p_evaluation_id);
  if v_body->>'planDigest' is distinct from v_source#>>'{planCandidate,digest}'
     or v_body->>'assessmentDigest' is distinct from v_source#>>'{evaluationResult,digest}' then
    raise exception 'DELIVERABLE_DISPOSITION_SOURCE_MISMATCH' using errcode = '23514';
  end if;
  v_run_id := (v_source#>>'{evaluationInput,runId}')::uuid;
  v_lane_id := (v_source#>>'{evaluationInput,laneId}')::uuid;
  v_generation := (v_source#>>'{evaluationInput,stageGeneration}')::bigint;

  select * into v_existing from private.evaluation_deliverable_disposition_records r
   where r.workspace_id=p_workspace_id and r.evaluation_id=p_evaluation_id for update;
  if found then
    if v_existing.attempt_id <> p_attempt_id or v_existing.plan_digest <> v_body->>'planDigest'
       or v_existing.assessment_digest <> v_body->>'assessmentDigest'
       or v_existing.manifest_digest <> v_digest or v_existing.canonical_manifest_body <> p_canonical_manifest_body then
      raise exception 'DELIVERABLE_DISPOSITION_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion',1,'state','persisted','replayed',true,
      'evaluationId',p_evaluation_id,'manifestDigest',v_digest);
  end if;

  insert into private.evaluation_deliverable_disposition_records(
    workspace_id,evaluation_id,run_id,lane_id,stage_generation,attempt_id,plan_digest,
    assessment_digest,manifest_digest,manifest_body,canonical_manifest_body
  ) values (
    p_workspace_id,p_evaluation_id,v_run_id,v_lane_id,v_generation,p_attempt_id,
    v_body->>'planDigest',v_body->>'assessmentDigest',v_digest,v_body,p_canonical_manifest_body
  );
  return jsonb_build_object('schemaVersion',1,'state','persisted','replayed',false,
    'evaluationId',p_evaluation_id,'manifestDigest',v_digest);
end
$$;

alter function private.persist_evaluation_deliverable_disposition_v1(uuid,uuid,uuid,jsonb,bytea) owner to noitra_rpc_owner;
revoke all on function private.persist_evaluation_deliverable_disposition_v1(uuid,uuid,uuid,jsonb,bytea)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.persist_evaluation_deliverable_disposition_v1(uuid,uuid,uuid,jsonb,bytea) to noitra_worker;
reset role;
commit;
