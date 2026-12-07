-- N4-09 append-only persistence for one exact candidate's gate input/result.
-- This stores receipt-binding evidence only; it does not authorize release.
grant select, references on public.run_lanes to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.evaluation_assessment_records (
  workspace_id uuid not null,
  evaluation_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation between 1 and 2147483647),
  candidate_manifest_digest text not null check (candidate_manifest_digest ~ '^[0-9a-f]{64}$'),
  subject_manifest_digest text not null check (subject_manifest_digest ~ '^[0-9a-f]{64}$'),
  intake_digest text not null check (intake_digest ~ '^[0-9a-f]{64}$'),
  rubric_digest text not null check (rubric_digest ~ '^[0-9a-f]{64}$'),
  scope_digest text not null check (scope_digest ~ '^[0-9a-f]{64}$'),
  evaluation_policy_revision text not null check (evaluation_policy_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  input_body jsonb not null check (jsonb_typeof(input_body) = 'object'
    and octet_length(convert_to(input_body::text, 'UTF8')) <= 4194304),
  canonical_input bytea not null check (octet_length(canonical_input) between 1 and 4194304),
  result_digest text not null check (result_digest ~ '^[0-9a-f]{64}$'),
  result_body jsonb not null check (jsonb_typeof(result_body) = 'object'
    and octet_length(convert_to(result_body::text, 'UTF8')) <= 1048576),
  canonical_result bytea not null check (octet_length(canonical_result) between 1 and 1048576),
  overall text not null check (overall in ('all_pass','failed','incomplete')),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, evaluation_id),
  unique (workspace_id, run_id, lane_id, stage_generation, evaluation_id),
  unique (workspace_id, run_id, lane_id, stage_generation, input_digest),
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  check (convert_from(canonical_input, 'UTF8')::jsonb = input_body),
  check (encode(extensions.digest(canonical_input, 'sha256'), 'hex') = input_digest),
  check (convert_from(canonical_result, 'UTF8')::jsonb = result_body),
  check (encode(extensions.digest(canonical_result, 'sha256'), 'hex') = result_digest),
  check (input_body->>'schemaVersion' = '1'
    and input_body - array[
      'schemaVersion','runId','laneId','stageGeneration','candidateManifestDigest',
      'subjectManifestDigest','intakeDigest','rubricDigest','scopeDigest',
      'evaluationPolicyRevision','gates','receipts'
    ]::text[] = '{}'::jsonb
    and input_body ?& array[
      'schemaVersion','runId','laneId','stageGeneration','candidateManifestDigest',
      'subjectManifestDigest','intakeDigest','rubricDigest','scopeDigest',
      'evaluationPolicyRevision','gates','receipts'
    ]
    and input_body->>'runId' = run_id::text
    and input_body->>'laneId' = lane_id::text
    and input_body->>'stageGeneration' = stage_generation::text
    and input_body->>'candidateManifestDigest' = candidate_manifest_digest
    and input_body->>'subjectManifestDigest' = subject_manifest_digest
    and input_body->>'intakeDigest' = intake_digest
    and input_body->>'rubricDigest' = rubric_digest
    and input_body->>'scopeDigest' = scope_digest
    and input_body->>'evaluationPolicyRevision' = evaluation_policy_revision
    and case when jsonb_typeof(input_body->'gates') = 'array'
      then jsonb_array_length(input_body->'gates') between 1 and 256 else false end
    and case when jsonb_typeof(input_body->'receipts') = 'array'
      then jsonb_array_length(input_body->'receipts') <= 256 else false end),
  check (result_body->>'schemaVersion' = '1'
    and result_body - array[
      'schemaVersion','inputDigest','evaluationPolicyRevision','interpretation',
      'overall','gateResults','reasons','digest'
    ]::text[] = '{}'::jsonb
    and result_body ?& array[
      'schemaVersion','inputDigest','evaluationPolicyRevision','interpretation',
      'overall','gateResults','reasons','digest'
    ]
    and result_body->>'inputDigest' = input_digest
    and result_body->>'evaluationPolicyRevision' = evaluation_policy_revision
    and result_body->>'interpretation' = 'receipt_binding_only'
    and result_body->>'overall' = overall
    and result_body->>'digest' ~ '^[0-9a-f]{64}$'
    and case when jsonb_typeof(result_body->'gateResults') = 'array'
      then jsonb_array_length(result_body->'gateResults') between 1 and 256 else false end
    and jsonb_typeof(result_body->'reasons') = 'array')
);

create index evaluation_assessment_records_subject
  on private.evaluation_assessment_records(workspace_id, run_id, lane_id, stage_generation, created_at, evaluation_id);

create table private.evaluation_gate_requirements (
  workspace_id uuid not null,
  evaluation_id uuid not null,
  gate_id text not null check (gate_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  gate_revision text not null check (gate_revision ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  target_artifact_digest text not null check (target_artifact_digest ~ '^[0-9a-f]{64}$'),
  mandatory boolean not null,
  applicability text not null check (applicability in ('applicable','proven_not_applicable','unresolved')),
  applicability_evidence_digest text check (applicability_evidence_digest ~ '^[0-9a-f]{64}$'),
  requirement_body jsonb not null check (jsonb_typeof(requirement_body) = 'object'
    and octet_length(convert_to(requirement_body::text, 'UTF8')) <= 65536),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, evaluation_id, gate_id),
  unique (workspace_id, evaluation_id, gate_id, gate_revision, target_artifact_digest),
  foreign key (workspace_id, evaluation_id)
    references private.evaluation_assessment_records(workspace_id, evaluation_id) on delete restrict,
  check ((applicability = 'proven_not_applicable') = (applicability_evidence_digest is not null)),
  check (requirement_body - array[
      'gateId','gateRevision','obligationIds','targetArtifactDigest','verifierRevision',
      'independencePolicyRevision','mandatory','applicability','applicabilityEvidenceDigest'
    ]::text[] = '{}'::jsonb
    and requirement_body ?& array[
      'gateId','gateRevision','obligationIds','targetArtifactDigest','verifierRevision',
      'independencePolicyRevision','mandatory','applicability','applicabilityEvidenceDigest'
    ]
    and case when jsonb_typeof(requirement_body->'obligationIds') = 'array'
      then jsonb_array_length(requirement_body->'obligationIds') between 1 and 256 else false end
    and requirement_body->>'gateId' = gate_id
    and requirement_body->>'gateRevision' = gate_revision
    and requirement_body->>'targetArtifactDigest' = target_artifact_digest
    and requirement_body->>'mandatory' = mandatory::text
    and requirement_body->>'applicability' = applicability
    and requirement_body->>'applicabilityEvidenceDigest' is not distinct from applicability_evidence_digest)
);
create index evaluation_gate_requirements_read
  on private.evaluation_gate_requirements(workspace_id, evaluation_id, mandatory, applicability, gate_id);

create table private.evaluation_gate_receipts (
  workspace_id uuid not null,
  evaluation_id uuid not null,
  gate_id text not null,
  gate_revision text not null,
  target_artifact_digest text not null check (target_artifact_digest ~ '^[0-9a-f]{64}$'),
  receipt_digest text not null check (receipt_digest ~ '^[0-9a-f]{64}$'),
  verdict text not null check (verdict in ('pass','fail','insufficient_evidence')),
  receipt_body jsonb not null check (jsonb_typeof(receipt_body) = 'object'
    and octet_length(convert_to(receipt_body::text, 'UTF8')) <= 65536),
  canonical_receipt bytea not null check (octet_length(canonical_receipt) between 1 and 65536),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, evaluation_id, gate_id),
  unique (workspace_id, evaluation_id, gate_id, receipt_digest),
  foreign key (workspace_id, evaluation_id, gate_id, gate_revision, target_artifact_digest)
    references private.evaluation_gate_requirements(workspace_id, evaluation_id, gate_id, gate_revision, target_artifact_digest) on delete restrict,
  check (receipt_body - array[
      'schemaVersion','runId','laneId','stageGeneration','gateId','gateRevision','obligationIds',
      'targetArtifactDigest','subjectManifestDigest','intakeDigest','rubricDigest','scopeDigest',
      'verifierRevision','independencePolicyRevision','evidenceRefs','verdict','reasonCodes'
    ]::text[] = '{}'::jsonb
    and receipt_body ?& array[
      'schemaVersion','runId','laneId','stageGeneration','gateId','gateRevision','obligationIds',
      'targetArtifactDigest','subjectManifestDigest','intakeDigest','rubricDigest','scopeDigest',
      'verifierRevision','independencePolicyRevision','evidenceRefs','verdict','reasonCodes'
    ]
    and jsonb_typeof(receipt_body->'evidenceRefs') = 'array'
    and jsonb_typeof(receipt_body->'obligationIds') = 'array'
    and case when jsonb_typeof(receipt_body->'evidenceRefs') = 'array'
      then jsonb_array_length(receipt_body->'evidenceRefs') between 1 and 256 else false end
    and case when jsonb_typeof(receipt_body->'obligationIds') = 'array'
      then jsonb_array_length(receipt_body->'obligationIds') between 1 and 256 else false end
    and case when jsonb_typeof(receipt_body->'reasonCodes') = 'array'
      then jsonb_array_length(receipt_body->'reasonCodes') <= 256
        and (verdict = 'pass' or jsonb_array_length(receipt_body->'reasonCodes') > 0)
      else false end
    and convert_from(canonical_receipt, 'UTF8')::jsonb = receipt_body
    and encode(extensions.digest(canonical_receipt, 'sha256'), 'hex') = receipt_digest
    and receipt_body->>'schemaVersion' = '1'
    and receipt_body->>'gateId' = gate_id
    and receipt_body->>'gateRevision' = gate_revision
    and receipt_body->>'targetArtifactDigest' = target_artifact_digest
    and receipt_body->>'verdict' = verdict)
);
create index evaluation_gate_receipts_subject
  on private.evaluation_gate_receipts(workspace_id, evaluation_id, gate_id, receipt_digest);

-- Relational rows are exact projections of the immutable JSON input bundle.
-- This prevents a later queue reader from seeing a gate or receipt that was
-- not part of the assessment input whose digest the evaluator verified.
create function private.validate_evaluation_gate_projection()
returns trigger language plpgsql set search_path = '' as $$
declare v_input jsonb; v_requirement jsonb; v_record private.evaluation_assessment_records%rowtype;
begin
  select * into v_record from private.evaluation_assessment_records e
   where e.workspace_id = new.workspace_id and e.evaluation_id = new.evaluation_id;
  if not found then raise exception 'EVALUATION_RECORD_NOT_FOUND' using errcode = '23503'; end if;
  v_input := v_record.input_body;

  if tg_table_name = 'evaluation_gate_requirements' then
    if not exists (
      select 1 from jsonb_array_elements(v_input->'gates') g(value)
       where g.value = new.requirement_body
    ) then
      raise exception 'EVALUATION_GATE_NOT_IN_INPUT' using errcode = '23514';
    end if;
  else
    select g.value into v_requirement
      from jsonb_array_elements(v_input->'gates') g(value)
     where g.value->>'gateId' = new.gate_id;
    if not found or not exists (
      select 1 from jsonb_array_elements(v_input->'receipts') r(value)
       where r.value->'body' = new.receipt_body
         and r.value->>'digest' = new.receipt_digest
    ) then
      raise exception 'EVALUATION_RECEIPT_NOT_IN_INPUT' using errcode = '23514';
    end if;
    if v_requirement->>'applicability' = 'proven_not_applicable'
       or new.receipt_body->>'runId' <> v_record.run_id::text
       or new.receipt_body->>'laneId' <> v_record.lane_id::text
       or new.receipt_body->>'stageGeneration' <> v_record.stage_generation::text
       or new.receipt_body->>'subjectManifestDigest' <> v_record.subject_manifest_digest
       or new.receipt_body->>'intakeDigest' <> v_record.intake_digest
       or new.receipt_body->>'rubricDigest' <> v_record.rubric_digest
       or new.receipt_body->>'scopeDigest' <> v_record.scope_digest
       or new.receipt_body->>'obligationIds' is distinct from v_requirement->>'obligationIds'
       or new.receipt_body->>'verifierRevision' is distinct from v_requirement->>'verifierRevision'
       or new.receipt_body->>'independencePolicyRevision' is distinct from v_requirement->>'independencePolicyRevision' then
      raise exception 'EVALUATION_RECEIPT_SCOPE_MISMATCH' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;
create trigger evaluation_gate_requirement_projection before insert
  on private.evaluation_gate_requirements for each row
  execute function private.validate_evaluation_gate_projection();
create trigger evaluation_gate_receipt_projection before insert
  on private.evaluation_gate_receipts for each row
  execute function private.validate_evaluation_gate_projection();

create function private.assert_complete_evaluation_gate_bundle()
returns trigger language plpgsql set search_path = '' as $$
declare v_input jsonb; v_result jsonb; v_expected integer; v_actual integer; v_expected_overall text;
begin
  select e.input_body, e.result_body into v_input, v_result
    from private.evaluation_assessment_records e
   where e.workspace_id = new.workspace_id and e.evaluation_id = new.evaluation_id;
  if not found then return null; end if;

  v_expected := jsonb_array_length(v_input->'gates');
  select count(*)::integer into v_actual from private.evaluation_gate_requirements g
   where g.workspace_id = new.workspace_id and g.evaluation_id = new.evaluation_id;
  if v_actual <> v_expected then
    raise exception 'EVALUATION_GATE_BUNDLE_INCOMPLETE' using errcode = '23514';
  end if;
  select count(*)::integer into v_actual from private.evaluation_gate_receipts r
   where r.workspace_id = new.workspace_id and r.evaluation_id = new.evaluation_id;
  if v_actual <> jsonb_array_length(v_input->'receipts')
     or jsonb_array_length(v_result->'gateResults') <> v_expected then
    raise exception 'EVALUATION_RECEIPT_BUNDLE_INCOMPLETE' using errcode = '23514';
  end if;
  if exists (
    select 1 from private.evaluation_gate_requirements g
     left join private.evaluation_gate_receipts gr
       on gr.workspace_id = g.workspace_id and gr.evaluation_id = g.evaluation_id and gr.gate_id = g.gate_id
     where g.workspace_id = new.workspace_id and g.evaluation_id = new.evaluation_id
       and not exists (
         select 1 from jsonb_array_elements(v_result->'gateResults') r(value)
          where r.value - array[
              'gateId','mandatory','verdict','receiptDigest','applicabilityEvidenceDigest','reasonCodes'
            ]::text[] = '{}'::jsonb
            and r.value ?& array[
              'gateId','mandatory','verdict','receiptDigest','applicabilityEvidenceDigest','reasonCodes'
            ]
            and r.value->>'gateId' = g.gate_id
            and r.value->>'mandatory' = g.mandatory::text
            and r.value->>'verdict' = case
              when g.applicability = 'proven_not_applicable' then 'not_applicable'
              when g.applicability = 'unresolved' then 'insufficient_evidence'
              when gr.receipt_digest is null then 'insufficient_evidence'
              else gr.verdict
            end
            and r.value->>'receiptDigest' is not distinct from case
              when g.applicability = 'proven_not_applicable' then null
              else gr.receipt_digest
            end
            and r.value->>'applicabilityEvidenceDigest' is not distinct from case
              when g.applicability = 'proven_not_applicable' then g.applicability_evidence_digest
              else null
            end
            and r.value->'reasonCodes' = case
              when g.applicability = 'proven_not_applicable' then '[]'::jsonb
              when g.applicability = 'unresolved' then '["GATE_APPLICABILITY_UNRESOLVED"]'::jsonb
              when gr.receipt_digest is null then '["REQUIRED_RECEIPT_MISSING"]'::jsonb
              else gr.receipt_body->'reasonCodes'
            end
       )
  ) then
    raise exception 'EVALUATION_RESULT_GATE_SET_MISMATCH' using errcode = '23514';
  end if;
  if not exists (
    select 1 from private.evaluation_gate_requirements g
     where g.workspace_id = new.workspace_id and g.evaluation_id = new.evaluation_id and g.mandatory
  ) then
    raise exception 'EVALUATION_MANDATORY_GATE_MISSING' using errcode = '23514';
  end if;

  select case
    when exists (
      select 1 from private.evaluation_gate_requirements g
      left join private.evaluation_gate_receipts r
        on r.workspace_id = g.workspace_id and r.evaluation_id = g.evaluation_id and r.gate_id = g.gate_id
      where g.workspace_id = new.workspace_id and g.evaluation_id = new.evaluation_id and g.mandatory
        and case
          when g.applicability = 'proven_not_applicable' then 'not_applicable'
          when g.applicability = 'unresolved' or r.receipt_digest is null then 'insufficient_evidence'
          else r.verdict
        end = 'fail'
    ) then 'failed'
    when exists (
      select 1 from private.evaluation_gate_requirements g
      left join private.evaluation_gate_receipts r
        on r.workspace_id = g.workspace_id and r.evaluation_id = g.evaluation_id and r.gate_id = g.gate_id
      where g.workspace_id = new.workspace_id and g.evaluation_id = new.evaluation_id and g.mandatory
        and case
          when g.applicability = 'proven_not_applicable' then 'not_applicable'
          when g.applicability = 'unresolved' or r.receipt_digest is null then 'insufficient_evidence'
          else r.verdict
        end = 'insufficient_evidence'
    ) then 'incomplete'
    else 'all_pass'
  end into v_expected_overall;
  if v_result->>'overall' <> v_expected_overall
     or v_result->'reasons' <> (case v_expected_overall
       when 'failed' then '["MANDATORY_GATE_FAILED"]'::jsonb
       when 'incomplete' then '["MANDATORY_GATE_INSUFFICIENT"]'::jsonb
       else '[]'::jsonb
     end) then
    raise exception 'EVALUATION_OVERALL_MISMATCH' using errcode = '23514';
  end if;
  return null;
end;
$$;
create constraint trigger evaluation_gate_bundle_complete_from_record
  after insert on private.evaluation_assessment_records deferrable initially deferred
  for each row execute function private.assert_complete_evaluation_gate_bundle();

create function private.persist_evaluation_assessment(
  p_workspace_id uuid,
  p_input jsonb,
  p_canonical_input bytea,
  p_input_digest text,
  p_result jsonb,
  p_canonical_result bytea,
  p_canonical_result_body bytea,
  p_canonical_receipts bytea[],
  p_result_digest text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_evaluation_id uuid;
  v_run_id uuid;
  v_lane_id uuid;
  v_generation bigint;
  v_overall text;
  v_inserted integer;
  v_index integer;
  v_receipt jsonb;
  v_existing private.evaluation_assessment_records%rowtype;
begin
  if p_workspace_id is null or p_input is null or p_result is null
     or p_canonical_input is null or p_canonical_result is null
     or p_canonical_result_body is null or p_canonical_receipts is null
     or p_input_digest is null or p_result_digest is null then
    raise exception 'INVALID_EVALUATION_PERSISTENCE_INPUT' using errcode = 'P0001';
  end if;

  v_run_id := (p_input->>'runId')::uuid;
  v_lane_id := (p_input->>'laneId')::uuid;
  v_generation := (p_input->>'stageGeneration')::bigint;
  v_overall := p_result->>'overall';

  if convert_from(p_canonical_result_body, 'UTF8')::jsonb <> p_result - 'digest'
     or encode(extensions.digest(p_canonical_result_body, 'sha256'), 'hex') <> p_result->>'digest'
     or cardinality(p_canonical_receipts) <> jsonb_array_length(p_input->'receipts')
     or (cardinality(p_canonical_receipts) > 0 and array_lower(p_canonical_receipts, 1) <> 1) then
    raise exception 'EVALUATION_CANONICAL_BODY_MISMATCH' using errcode = '23514';
  end if;

  if not exists (
    select 1 from private.execution_attempts a
     where a.workspace_id = p_workspace_id and a.run_id = v_run_id and a.lane_id = v_lane_id
       and a.stage_generation = v_generation and a.dispatch_state = 'finished'
       and a.content_state = 'candidate_ready'
       and a.candidate_manifest->>'digest' = p_input->>'candidateManifestDigest'
  ) then
    raise exception 'EVALUATION_CANDIDATE_ATTEMPT_NOT_FOUND' using errcode = '23514';
  end if;

  for v_index in 1..cardinality(p_canonical_receipts) loop
    v_receipt := p_input->'receipts'->(v_index - 1);
    if convert_from(p_canonical_receipts[v_index], 'UTF8')::jsonb <> v_receipt->'body'
       or encode(extensions.digest(p_canonical_receipts[v_index], 'sha256'), 'hex') <> v_receipt->>'digest' then
      raise exception 'EVALUATION_RECEIPT_DIGEST_MISMATCH' using errcode = '23514';
    end if;
  end loop;

  insert into private.evaluation_assessment_records(
    workspace_id, run_id, lane_id, stage_generation,
    candidate_manifest_digest, subject_manifest_digest, intake_digest,
    rubric_digest, scope_digest, evaluation_policy_revision,
    input_digest, input_body, canonical_input,
    result_digest, result_body, canonical_result, overall
  ) values (
    p_workspace_id, v_run_id, v_lane_id, v_generation,
    p_input->>'candidateManifestDigest', p_input->>'subjectManifestDigest',
    p_input->>'intakeDigest', p_input->>'rubricDigest', p_input->>'scopeDigest',
    p_input->>'evaluationPolicyRevision', p_input_digest, p_input, p_canonical_input,
    p_result_digest, p_result, p_canonical_result, v_overall
  ) on conflict (workspace_id, run_id, lane_id, stage_generation, input_digest) do nothing
  returning evaluation_id into v_evaluation_id;
  get diagnostics v_inserted = row_count;

  if v_inserted = 0 then
    select * into v_existing from private.evaluation_assessment_records e
     where e.workspace_id = p_workspace_id and e.run_id = v_run_id
       and e.lane_id = v_lane_id and e.stage_generation = v_generation
       and e.input_digest = p_input_digest;
    if not found or v_existing.input_body <> p_input
       or v_existing.canonical_input <> p_canonical_input
       or v_existing.result_body <> p_result
       or v_existing.canonical_result <> p_canonical_result
       or v_existing.result_digest <> p_result_digest then
      raise exception 'EVALUATION_IDEMPOTENCY_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion', 1, 'evaluationId', v_existing.evaluation_id,
      'inputDigest', v_existing.input_digest, 'resultDigest', v_existing.result_digest,
      'overall', v_existing.overall, 'interpretation', 'receipt_binding_only', 'replayed', true);
  end if;

  insert into private.evaluation_gate_requirements(
    workspace_id, evaluation_id, gate_id, gate_revision, target_artifact_digest,
    mandatory, applicability, applicability_evidence_digest, requirement_body
  )
  select p_workspace_id, v_evaluation_id, g.value->>'gateId', g.value->>'gateRevision',
    g.value->>'targetArtifactDigest', (g.value->>'mandatory')::boolean,
    g.value->>'applicability', g.value->>'applicabilityEvidenceDigest', g.value
  from jsonb_array_elements(p_input->'gates') g(value)
  order by g.value->>'gateId' collate "C";

  insert into private.evaluation_gate_receipts(
    workspace_id, evaluation_id, gate_id, gate_revision,
    target_artifact_digest, receipt_digest, verdict, receipt_body, canonical_receipt
  )
  select p_workspace_id, v_evaluation_id, r.value->'body'->>'gateId',
    r.value->'body'->>'gateRevision', r.value->'body'->>'targetArtifactDigest',
    r.value->>'digest', r.value->'body'->>'verdict', r.value->'body', p_canonical_receipts[r.ordinality::integer]
  from jsonb_array_elements(p_input->'receipts') with ordinality r(value, ordinality)
  order by r.value->'body'->>'gateId' collate "C";

  return jsonb_build_object('schemaVersion', 1, 'evaluationId', v_evaluation_id,
    'inputDigest', p_input_digest, 'resultDigest', p_result_digest,
    'overall', v_overall, 'interpretation', 'receipt_binding_only', 'replayed', false);
end;
$$;

create trigger evaluation_assessment_records_append_only before update or delete
  on private.evaluation_assessment_records for each row execute function private.reject_append_only_change();
create trigger evaluation_gate_requirements_append_only before update or delete
  on private.evaluation_gate_requirements for each row execute function private.reject_append_only_change();
create trigger evaluation_gate_receipts_append_only before update or delete
  on private.evaluation_gate_receipts for each row execute function private.reject_append_only_change();

alter table private.evaluation_assessment_records enable row level security;
alter table private.evaluation_gate_requirements enable row level security;
alter table private.evaluation_gate_receipts enable row level security;
revoke all on private.evaluation_assessment_records, private.evaluation_gate_requirements,
  private.evaluation_gate_receipts from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on private.evaluation_assessment_records,
  private.evaluation_gate_requirements, private.evaluation_gate_receipts to noitra_rpc_owner;
revoke all on function private.validate_evaluation_gate_projection(),
  private.assert_complete_evaluation_gate_bundle()
  from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.persist_evaluation_assessment(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text)
  from public, anon, authenticated, noitra_web;
grant execute on function private.persist_evaluation_assessment(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text)
  to noitra_worker;
reset role;

