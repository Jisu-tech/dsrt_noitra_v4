-- Publish a single-node live answer only after exact candidate, report, gate,
-- and current verifier-authority checks all pass in one transaction.
begin;

grant select, insert on public.lane_results to noitra_rpc_owner;
grant select on public.runs, public.run_lanes, public.route_bindings,
  public.route_bound_nodes, public.route_binding_invalidation_events,
  public.workspaces, public.memberships, public.mode_entitlements, public.policy_revisions,
  public.quotes, public.route_decisions, public.deployment_revisions, public.catalog_snapshots,
  public.registry_endpoint_configs, public.registry_capability_revisions,
  public.registry_route_health, public.route_controls,
  public.registry_managed_pool_grants, public.registry_managed_pool_grant_events,
  private.execution_attempts, private.execution_node_jobs,
  private.execution_node_job_events, private.evaluation_assessment_records,
  private.evaluation_gate_requirements, private.evaluation_gate_receipts,
  private.evaluation_gate_attestations, private.evaluation_verifier_keys,
  private.evaluation_verifier_key_events to noitra_rpc_owner;
grant select, update on public.runs, public.run_lanes, public.jobs to noitra_rpc_owner;
grant select, insert on public.run_events to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.evaluation_release_reports (
  workspace_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  evaluation_id uuid not null,
  report_digest text not null check (report_digest ~ '^[0-9a-f]{64}$'),
  report_body jsonb not null check (jsonb_typeof(report_body) = 'object'
    and octet_length(convert_to(report_body::text, 'UTF8')) <= 1048576),
  canonical_report_body bytea not null check (octet_length(canonical_report_body) between 1 and 1048576),
  candidate_attempt_id uuid not null,
  candidate_digest text not null check (candidate_digest ~ '^[0-9a-f]{64}$'),
  published_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, run_id, lane_id),
  unique (workspace_id, evaluation_id),
  foreign key (workspace_id, evaluation_id)
    references private.evaluation_assessment_records(workspace_id, evaluation_id) on delete restrict,
  foreign key (workspace_id, candidate_attempt_id)
    references private.execution_attempts(workspace_id, attempt_id) on delete restrict,
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  check (convert_from(canonical_report_body, 'UTF8')::jsonb = report_body),
  check (encode(extensions.digest(canonical_report_body, 'sha256'), 'hex') = report_digest),
  check (report_body->>'recommendation' = 'eligible'
    and jsonb_array_length(report_body->'unresolvedGateIds') = 0
    and jsonb_array_length(report_body->'omittedDeliverableIds') = 0
    and jsonb_array_length(report_body->'eligibleDeliverableIds') > 0
    and jsonb_array_length(report_body->'defects') = 0)
);
alter table private.evaluation_release_reports enable row level security;
revoke all on private.evaluation_release_reports from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on private.evaluation_release_reports to noitra_rpc_owner;
create trigger evaluation_release_reports_append_only before update or delete
  on private.evaluation_release_reports for each row execute function private.reject_append_only_change();

create function private.validate_evaluated_lane_result_publication()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.execution_profile <> 'live' then return new; end if;
  if new.payload - array[
      'schemaVersion','kind','content','contentSha256','candidateManifestDigest',
      'evaluationDigest','releaseReportDigest'
    ]::text[] <> '{}'::jsonb
     or not (new.payload ?& array[
      'schemaVersion','kind','content','contentSha256','candidateManifestDigest',
      'evaluationDigest','releaseReportDigest'
    ])
     or new.payload->>'schemaVersion' <> '1'
     or new.payload->>'kind' <> 'evaluated_answer'
     or jsonb_typeof(new.payload->'content') <> 'string'
     or encode(extensions.digest(convert_to(new.payload->>'content','UTF8'),'sha256'),'hex')
        <> (new.payload->>'contentSha256')
     or not exists (
       select 1 from private.evaluation_release_reports r
       join private.evaluation_assessment_records e on e.workspace_id=r.workspace_id
         and e.evaluation_id=r.evaluation_id
       join private.execution_attempts a on a.workspace_id=r.workspace_id
         and a.attempt_id=r.candidate_attempt_id
       where r.workspace_id=new.workspace_id and r.run_id=new.run_id and r.lane_id=new.lane_id
         and r.report_digest=(new.payload->>'releaseReportDigest')
         and r.candidate_digest=(new.payload->>'contentSha256')
         and r.candidate_digest=a.candidate_digest
         and r.evaluation_id=e.evaluation_id and e.result_digest=(new.payload->>'evaluationDigest')
         and a.candidate_manifest->>'digest'=(new.payload->>'candidateManifestDigest')
         and a.candidate_manifest->'body'->>'contentSha256'=(new.payload->>'contentSha256')
         and r.report_body->>'recommendation'='eligible'
     ) then
    raise exception 'LIVE_LANE_RESULT_WITHOUT_RELEASE_EVIDENCE' using errcode = '23514';
  end if;
  return new;
end
$$;
alter function private.validate_evaluated_lane_result_publication() owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.validate_evaluated_lane_result_publication() to postgres;
reset role;
create trigger lane_results_require_release_evidence before insert or update
  on public.lane_results for each row execute function private.validate_evaluated_lane_result_publication();
set local role noitra_rpc_owner;

create function private.publish_evaluated_lane_result(
  p_workspace_id uuid,
  p_run_id uuid,
  p_lane_id uuid,
  p_attempt_id uuid,
  p_evaluation_id uuid,
  p_report jsonb,
  p_canonical_report_body bytea,
  p_content text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs%rowtype;
  v_lane public.run_lanes%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_evaluation private.evaluation_assessment_records%rowtype;
  v_report_body jsonb;
  v_report_digest text;
  v_content_digest text;
  v_payload jsonb;
  v_payload_digest text;
  v_existing public.lane_results%rowtype;
  v_inserted_report private.evaluation_release_reports%rowtype;
  v_seq bigint;
  v_now timestamptz := clock_timestamp();
  v_key_lock record;
begin
  if p_workspace_id is null or p_run_id is null or p_lane_id is null or p_attempt_id is null
     or p_evaluation_id is null or p_report is null or p_canonical_report_body is null or p_content is null
     or octet_length(convert_to(p_content, 'UTF8')) not between 1 and 2097152
     or jsonb_typeof(p_report) is distinct from 'object'
     or p_report - array['schemaVersion','body','digest']::text[] <> '{}'::jsonb
     or p_report->>'schemaVersion' <> '1'
     or jsonb_typeof(p_report->'body') is distinct from 'object'
     or p_report->'body' - array[
       'schemaVersion','intakeDigest','subjectManifestDigest','scopeDigest','rubricDigest',
       'evaluationPolicyRevision','receiptDigests','unresolvedGateIds','defects',
       'eligibleDeliverableIds','omittedDeliverableIds','recommendation'
     ]::text[] <> '{}'::jsonb
     or not (p_report->'body' ?& array[
       'schemaVersion','intakeDigest','subjectManifestDigest','scopeDigest','rubricDigest',
       'evaluationPolicyRevision','receiptDigests','unresolvedGateIds','defects',
       'eligibleDeliverableIds','omittedDeliverableIds','recommendation'
     ]) then
    raise exception 'RELEASE_INPUT_INVALID' using errcode = 'P0001';
  end if;
  v_report_body := p_report->'body';
  v_report_digest := encode(extensions.digest(p_canonical_report_body, 'sha256'), 'hex');
  v_content_digest := encode(extensions.digest(convert_to(p_content, 'UTF8'), 'sha256'), 'hex');
  if convert_from(p_canonical_report_body, 'UTF8')::jsonb is distinct from v_report_body
     or p_report->>'digest' is distinct from v_report_digest
     or v_report_body->>'schemaVersion' <> '1'
     or v_report_body->>'recommendation' <> 'eligible'
     or jsonb_typeof(v_report_body->'receiptDigests') is distinct from 'array'
     or jsonb_typeof(v_report_body->'unresolvedGateIds') is distinct from 'array'
     or jsonb_array_length(v_report_body->'unresolvedGateIds') <> 0
     or jsonb_typeof(v_report_body->'defects') is distinct from 'array'
     or jsonb_array_length(v_report_body->'defects') <> 0
     or jsonb_typeof(v_report_body->'eligibleDeliverableIds') is distinct from 'array'
     or jsonb_array_length(v_report_body->'eligibleDeliverableIds') = 0
     or jsonb_typeof(v_report_body->'omittedDeliverableIds') is distinct from 'array'
     or jsonb_array_length(v_report_body->'omittedDeliverableIds') <> 0 then
    raise exception 'RELEASE_REPORT_INVALID' using errcode = '23514';
  end if;

  select * into v_run from public.runs r
   where r.workspace_id=p_workspace_id and r.id=p_run_id for update;
  select * into v_lane from public.run_lanes l
   where l.workspace_id=p_workspace_id and l.run_id=p_run_id and l.id=p_lane_id for update;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select * into v_existing from public.lane_results lr
   where lr.workspace_id=p_workspace_id and lr.run_id=p_run_id and lr.lane_id=p_lane_id;
  if found then
    select * into v_inserted_report from private.evaluation_release_reports r
     where r.workspace_id=p_workspace_id and r.run_id=p_run_id and r.lane_id=p_lane_id;
    if v_existing.execution_profile='live' and v_existing.payload->>'kind'='evaluated_answer'
       and v_existing.payload->>'content'=p_content
       and v_existing.payload->>'contentSha256'=v_content_digest
       and v_existing.payload->>'releaseReportDigest'=v_report_digest
       and v_inserted_report.evaluation_id=p_evaluation_id
       and v_inserted_report.report_digest=v_report_digest
       and v_inserted_report.candidate_attempt_id=p_attempt_id
       and v_inserted_report.candidate_digest=v_existing.payload->>'candidateManifestDigest' then
      return jsonb_build_object('schemaVersion',1,'state','published','replayed',true,
        'runId',p_run_id,'laneId',p_lane_id,'contentSha256',v_content_digest,
        'evaluationDigest',v_existing.payload->>'evaluationDigest','releaseReportDigest',v_report_digest);
    end if;
    raise exception 'RELEASE_PUBLICATION_CONFLICT' using errcode = 'P0001';
  end if;
  if v_run.status <> 'running' or v_run.kind <> 'work' or v_lane.status <> 'running'
     or v_run.manifest->>'profile' <> 'live' then
    raise exception 'RELEASE_RUN_NOT_ACTIVE' using errcode = 'P0001';
  end if;
  if (select count(*) from public.run_lanes l where l.workspace_id=p_workspace_id and l.run_id=p_run_id) <> 1 then
    raise exception 'RELEASE_RUN_SCOPE_UNSUPPORTED' using errcode = '55000';
  end if;
  if not exists (
    select 1 from public.workspaces w
    join public.memberships m on m.workspace_id=w.id and m.user_id=v_run.user_id
    join public.mode_entitlements mode on mode.workspace_id=w.id and mode.kind='work'
    join public.policy_revisions policy on policy.id=(v_run.manifest->>'policyRevisionId')::uuid
    where w.id=p_workspace_id and w.state='active' and m.state='active'
      and mode.enabled and policy.state='approved'
  ) then raise exception 'RELEASE_CURRENT_AUTHORITY_REVOKED' using errcode = '23514'; end if;

  select * into v_attempt from private.execution_attempts a
   where a.workspace_id=p_workspace_id and a.attempt_id=p_attempt_id
     and a.run_id=p_run_id and a.lane_id=p_lane_id for share;
  if not found or v_attempt.dispatch_state <> 'finished' or v_attempt.content_state <> 'candidate_ready'
     or v_attempt.candidate_manifest is null or v_attempt.provider_identity_drift
     or v_attempt.settlement_state not in ('settled','adjusted')
     or v_attempt.candidate_manifest->'body'->>'declaredMediaType' <> 'text/plain'
     or v_attempt.candidate_manifest->'body'->>'finish' <> 'complete'
     or v_attempt.candidate_manifest->'body'->>'byteLength' <> octet_length(convert_to(p_content, 'UTF8'))::text then
    raise exception 'RELEASE_CANDIDATE_UNAVAILABLE' using errcode = '23514';
  end if;
  if v_content_digest <> v_attempt.candidate_digest
     or v_content_digest <> (v_attempt.candidate_manifest->'body'->>'contentSha256') then
    raise exception 'RELEASE_CANDIDATE_DIGEST_MISMATCH' using errcode = '23514';
  end if;

  if not exists (
    select 1 from public.route_bindings b
    join public.route_bound_nodes n on n.workspace_id=b.workspace_id and n.route_binding_id=b.route_binding_id
      and n.run_id=b.run_id and n.lane_id=b.lane_id and n.stage_generation=b.stage_generation
    join public.route_decisions decision on decision.workspace_id=b.workspace_id
      and decision.route_decision_id=b.route_decision_id and decision.run_id=b.run_id
      and decision.lane_id=b.lane_id and decision.stage_generation=b.stage_generation
      and decision.status in ('selected','selected_approximate')
    join public.quotes q on q.workspace_id=b.workspace_id and q.consumed_run_id=b.run_id
      and q.user_id=v_run.user_id
    join public.deployment_revisions d on d.id=n.deployment_revision_id
      and d.lifecycle_state in ('verified','active') and d.valid_until>v_now
      and d.policy_revision_id=(q.pins#>>'{routeAdmissionPins,routingPolicyRevisionId}')::uuid
    join public.policy_revisions route_policy on route_policy.id=d.policy_revision_id
      and route_policy.state='approved'
    join public.catalog_snapshots catalog on catalog.id=d.catalog_snapshot_id
      and catalog.expires_at>v_now and b.binding_body->>'catalogDigest'=catalog.source_digest
      and q.pins#>>'{routeAdmissionPins,catalogSnapshotId}'=catalog.id::text
    join public.registry_endpoint_configs endpoint on endpoint.provider_id=d.registry_provider_id
      and endpoint.config_key=d.endpoint_config_key and endpoint.surface_id=d.surface_id
      and endpoint.endpoint_origin=d.endpoint_origin and endpoint.approval_state='approved'
    join public.registry_capability_revisions capability on capability.id=n.capability_revision_id
      and capability.deployment_revision_id=d.id and capability.state='active'
      and capability.policy_revision_id=d.policy_revision_id and capability.valid_until>v_now
    join public.registry_route_health health on health.deployment_revision_id=d.id
      and health.state='healthy' and health.valid_until>v_now
    join public.route_controls control on control.deployment_revision_id=d.id
      and control.enabled and control.epoch=n.route_control_epoch
    join private.execution_node_jobs j on j.workspace_id=b.workspace_id and j.route_binding_id=b.route_binding_id
      and j.run_id=b.run_id and j.lane_id=b.lane_id and j.stage_generation=b.stage_generation and j.node_id=n.node_id
    join private.execution_node_job_events e on e.workspace_id=j.workspace_id and e.execution_job_id=j.execution_job_id
      and e.event_type='succeeded'
    where b.workspace_id=p_workspace_id and b.route_binding_id=v_attempt.route_binding_id
      and b.run_id=p_run_id and b.lane_id=p_lane_id and b.stage_generation=v_attempt.stage_generation
      and n.node_id=v_attempt.node_id and n.execution_kind='model' and j.execution_kind='model'
      and j.state='succeeded' and cardinality(j.depends_on)=0
      and (select count(*) from public.route_bound_nodes all_nodes
        where all_nodes.workspace_id=b.workspace_id and all_nodes.route_binding_id=b.route_binding_id)=1
      and not exists (select 1 from public.route_binding_invalidation_events i
        where i.workspace_id=b.workspace_id and i.route_binding_id=b.route_binding_id)
      and (
        (n.credential_source_kind='managed_pool_grant' and exists (
          select 1 from public.registry_managed_pool_grants g
          where g.grant_key=n.grant_ref and g.workspace_id=p_workspace_id
            and g.deployment_revision_id=d.id and g.policy_revision_id=d.policy_revision_id
            and g.mode='work' and g.epoch=n.credential_epoch and g.state='active'
            and g.valid_from<=v_now and g.valid_until>v_now
            and n.bound_node->>'operation'=any(g.allowed_operations)
            and not exists (select 1 from jsonb_array_elements_text(n.bound_node->'requiredDataClasses') required(class_id)
              where not (required.class_id=any(g.allowed_data_classes)))
            and exists (select 1 from jsonb_array_elements(q.pins#>'{routeAuthoritySource,grantSources}') pinned(value)
              where pinned.value#>>'{grant,grantId}'=g.grant_key::text
                and pinned.value#>>'{grant,payerRef}'=g.payer_ref
                and pinned.value#>>'{grant,policyRevisionId}'=g.policy_revision_id::text
                and pinned.value#>>'{grant,mode}'=g.mode)
            and not exists (select 1 from public.registry_managed_pool_grant_events ge
              where ge.grant_key=g.grant_key and ge.epoch=g.epoch and ge.action<>'issued')
        ))
        or (n.credential_source_kind='byok_entitlement'
          and private.read_byok_route_authority_source(v_run.user_id,p_workspace_id,
            n.grant_ref,n.bound_node->>'operation') is not null)
      )
      and e.lease_fence=v_attempt.lease_fence
  ) then raise exception 'RELEASE_NODE_NOT_FINAL' using errcode = '23514'; end if;

  select * into v_evaluation from private.evaluation_assessment_records e
   where e.workspace_id=p_workspace_id and e.evaluation_id=p_evaluation_id
     and e.run_id=p_run_id and e.lane_id=p_lane_id
     and e.stage_generation=v_attempt.stage_generation
     and e.candidate_manifest_digest=v_attempt.candidate_manifest->>'digest' for share;
  if not found or v_evaluation.overall <> 'all_pass'
     or v_report_body->>'intakeDigest' <> v_evaluation.intake_digest
     or v_report_body->>'subjectManifestDigest' <> v_evaluation.subject_manifest_digest
     or v_report_body->>'scopeDigest' <> v_evaluation.scope_digest
     or v_report_body->>'rubricDigest' <> v_evaluation.rubric_digest
     or v_report_body->>'evaluationPolicyRevision' <> v_evaluation.evaluation_policy_revision
     or v_evaluation.result_body->>'overall' <> 'all_pass'
     or exists (select 1 from jsonb_array_elements(v_evaluation.result_body->'gateResults') g
       where g->>'verdict' not in ('pass','not_applicable')) then
    raise exception 'RELEASE_EVALUATION_NOT_ELIGIBLE' using errcode = '23514';
  end if;
  if jsonb_array_length(v_report_body->'receiptDigests') <>
       (select count(*) from private.evaluation_gate_receipts r
         where r.workspace_id=p_workspace_id and r.evaluation_id=p_evaluation_id)
     or exists (select 1 from private.evaluation_gate_receipts r
       where r.workspace_id=p_workspace_id and r.evaluation_id=p_evaluation_id
         and not (v_report_body->'receiptDigests' @> jsonb_build_array(r.receipt_digest))) then
    raise exception 'RELEASE_REPORT_RECEIPTS_MISMATCH' using errcode = '23514';
  end if;
  -- Serialize the final release decision with verifier-key revocation. The same
  -- advisory-key domain is used by private.revoke_evaluation_verifier_key.
  for v_key_lock in
    select distinct a.verifier_revision, a.key_id
      from private.evaluation_gate_requirements g
      join private.evaluation_gate_receipts r on r.workspace_id=g.workspace_id
        and r.evaluation_id=g.evaluation_id and r.gate_id=g.gate_id
      join private.evaluation_gate_attestations a on a.workspace_id=r.workspace_id
        and a.evaluation_id=r.evaluation_id and a.gate_id=r.gate_id
     where g.workspace_id=p_workspace_id and g.evaluation_id=p_evaluation_id
       and g.applicability='applicable'
     order by a.verifier_revision, a.key_id
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      'evaluation-verifier-key:' || v_key_lock.verifier_revision || ':' || v_key_lock.key_id, 0));
  end loop;
  v_now := clock_timestamp();
  if exists (
    select 1 from private.evaluation_gate_requirements g
    left join private.evaluation_gate_receipts r on r.workspace_id=g.workspace_id
      and r.evaluation_id=g.evaluation_id and r.gate_id=g.gate_id
    left join private.evaluation_gate_attestations a on a.workspace_id=r.workspace_id
      and a.evaluation_id=r.evaluation_id and a.gate_id=r.gate_id
    left join private.evaluation_verifier_keys k on k.verifier_revision=a.verifier_revision and k.key_id=a.key_id
    left join private.evaluation_verifier_key_events rev on rev.verifier_revision=k.verifier_revision
      and rev.key_id=k.key_id and rev.action='revoked'
    where g.workspace_id=p_workspace_id and g.evaluation_id=p_evaluation_id
      and g.applicability='applicable'
      and (r.receipt_digest is null or r.verdict <> 'pass' or a.receipt_digest is distinct from r.receipt_digest
        or k.key_id is null or v_now < k.valid_from or v_now >= k.valid_until
        or (rev.created_at is not null and v_now >= rev.created_at)
        or a.issued_at < k.valid_from or a.issued_at >= k.valid_until
        or (rev.created_at is not null and a.issued_at >= rev.created_at))
  ) then raise exception 'RELEASE_VERIFIER_AUTHORITY_INVALID' using errcode = '23514'; end if;
  if exists (
    select 1 from private.evaluation_gate_receipts r
    where r.workspace_id=p_workspace_id and r.evaluation_id=p_evaluation_id
      and not (v_report_body->'receiptDigests' @> jsonb_build_array(r.receipt_digest))
  ) then raise exception 'RELEASE_REPORT_RECEIPTS_MISMATCH' using errcode = '23514'; end if;

  v_payload := jsonb_build_object('schemaVersion',1,'kind','evaluated_answer','content',p_content,
    'contentSha256',v_content_digest,'candidateManifestDigest',v_attempt.candidate_manifest->>'digest',
    'evaluationDigest',v_evaluation.result_digest,'releaseReportDigest',v_report_digest);
  v_payload_digest := encode(extensions.digest(convert_to(v_payload::text, 'UTF8'), 'sha256'), 'hex');
  insert into private.evaluation_release_reports(workspace_id,run_id,lane_id,evaluation_id,
    report_digest,report_body,canonical_report_body,candidate_attempt_id,candidate_digest)
  values(p_workspace_id,p_run_id,p_lane_id,p_evaluation_id,v_report_digest,v_report_body,
    p_canonical_report_body,p_attempt_id,v_content_digest);
  insert into public.lane_results(workspace_id,run_id,lane_id,execution_profile,payload,payload_digest)
  values(p_workspace_id,p_run_id,p_lane_id,'live',v_payload,v_payload_digest);
  update public.run_lanes set status='succeeded'
   where workspace_id=p_workspace_id and run_id=p_run_id and id=p_lane_id and status='running';
  if not found then raise exception 'RELEASE_LANE_STATE_CONFLICT' using errcode = 'P0001'; end if;
  update public.jobs set state='completed'
   where workspace_id=p_workspace_id and run_id=p_run_id and lane_id=p_lane_id
     and state='ready' and gate_state='execution';
  if not found then raise exception 'RELEASE_EXECUTION_STAGE_NOT_READY' using errcode = 'P0001'; end if;
  update public.runs set status='succeeded',status_version=status_version+1,updated_at=v_now
   where workspace_id=p_workspace_id and id=p_run_id and status='running';
  if not found then raise exception 'RELEASE_RUN_STATE_CONFLICT' using errcode = 'P0001'; end if;
  select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e
   where e.workspace_id=p_workspace_id and e.run_id=p_run_id;
  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace_id,p_run_id,v_seq,'EvaluatedAnswerPublished',jsonb_build_object(
    'schemaVersion',1,'runId',p_run_id,'seq',v_seq,'reasonCategory',null,'laneId',p_lane_id,
    'contentSha256',v_content_digest,'evaluationDigest',v_evaluation.result_digest,
    'releaseReportDigest',v_report_digest));
  insert into public.run_events(workspace_id,run_id,seq,kind,payload)
  values(p_workspace_id,p_run_id,v_seq+1,'RunTerminal',jsonb_build_object(
    'status','succeeded','profile','live'));
  return jsonb_build_object('schemaVersion',1,'state','published','replayed',false,
    'runId',p_run_id,'laneId',p_lane_id,'contentSha256',v_content_digest,
    'evaluationDigest',v_evaluation.result_digest,'releaseReportDigest',v_report_digest);
end
$$;

alter function private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)
  owner to noitra_rpc_owner;
revoke all on function private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant execute on function private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)
  to noitra_worker;
reset role;
commit;
