-- N4-04 fenced context handoff, scope freezing, and authorized citation projection.

create table private.context_handoff_outbox (
  workspace_id uuid not null,
  outbox_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  pack_id uuid not null,
  event_type text not null check (event_type in ('planning_ready', 'planning_partial', 'planning_segmented')),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, outbox_id),
  unique (workspace_id, run_id, lane_id, stage_generation),
  foreign key (workspace_id, run_id, lane_id) references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  foreign key (workspace_id, pack_id) references private.context_packs(workspace_id, pack_id) on delete restrict
);
alter table private.context_handoff_outbox enable row level security;
revoke all on private.context_handoff_outbox from public, anon, authenticated, noitra_web, noitra_worker;
grant select, insert on private.context_handoff_outbox to noitra_rpc_owner;

create function private.reject_context_handoff_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;
create trigger context_handoff_outbox_append_only before update or delete on private.context_handoff_outbox
  for each row execute function private.reject_context_handoff_change();
revoke all on function private.reject_context_handoff_change() from public, anon, authenticated;

create function private.context_source_accessible(
  p_workspace_id uuid, p_scope_id uuid, p_source_version_id uuid,
  p_objective_id text, p_purpose text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_scope private.context_scopes%rowtype; v_member private.context_scope_members%rowtype;
  v_source private.context_source_versions%rowtype; v_grant_id uuid;
  v_membership_epoch bigint; v_policy_status text;
begin
  select * into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.scope_id = p_scope_id;
  if not found or exists (select 1 from private.context_scope_revocations r
    where r.workspace_id = p_workspace_id and r.scope_id = p_scope_id) then return false; end if;
  select m.epoch into v_membership_epoch from public.memberships m
   join public.workspaces w on w.id = m.workspace_id
   where m.workspace_id = p_workspace_id and m.user_id = v_scope.principal_id
     and m.state = 'active' and w.state = 'active' for share of m, w;
  if not found or v_membership_epoch <> v_scope.membership_epoch then return false; end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   join public.policy_revisions p on p.id = s.policy_revision_id and p.state = 'approved'
   where s.policy_revision_id = v_scope.policy_revision_id for share of s;
  if not found or v_policy_status <> 'active' then return false; end if;
  select * into v_member from private.context_scope_members m
   where m.workspace_id = p_workspace_id and m.scope_id = p_scope_id
     and m.source_version_id = p_source_version_id;
  if not found or not exists (select 1 from private.context_scope_member_objectives o
    where o.workspace_id = p_workspace_id and o.scope_id = p_scope_id
      and o.source_version_id = p_source_version_id and o.objective_id = p_objective_id) then return false; end if;
  select g.grant_id into v_grant_id from private.context_scope_member_purposes sp
   join private.context_source_grants g on g.workspace_id = sp.workspace_id
     and g.source_version_id = sp.source_version_id and g.principal_id = v_scope.principal_id
     and g.grant_id = sp.grant_id and g.grant_epoch = sp.grant_epoch
   where sp.workspace_id = p_workspace_id and sp.scope_id = p_scope_id
     and sp.source_version_id = p_source_version_id and sp.purpose = p_purpose
     and g.active and p_purpose = any(g.allowed_purposes)
     and (g.expires_at is null or g.expires_at > statement_timestamp())
   for share of g;
  if not found then return false; end if;
  select * into v_source from private.context_source_versions s
   where s.workspace_id = p_workspace_id and s.source_version_id = p_source_version_id;
  if not found then return false; end if;

  if v_source.source_kind = 'task' then
    return exists (select 1 from private.context_task_source_refs tr
      join public.runs r on r.workspace_id = tr.workspace_id and r.id = v_scope.run_id
      join public.input_snapshots i on i.workspace_id = tr.workspace_id and i.id = tr.input_id
      where tr.workspace_id = p_workspace_id and tr.source_version_id = p_source_version_id
        and tr.input_id = r.input_id and i.digest = v_scope.intake_digest);
  elsif v_source.source_kind = 'attachment' then
    perform 1 from private.context_attachment_source_refs ar
      join private.attachments a on a.workspace_id = ar.workspace_id and a.id = ar.attachment_id
      join private.run_input_refs rr on rr.workspace_id = ar.workspace_id
        and rr.attachment_id = ar.attachment_id and rr.version_id = ar.artifact_version_id
      where ar.workspace_id = p_workspace_id and ar.source_version_id = p_source_version_id
        and rr.run_id = v_scope.run_id and rr.user_id = v_scope.principal_id
        and a.state = 'ready' and a.access_epoch = v_member.source_access_epoch for share of a;
    return found;
  elsif v_source.source_kind = 'turn' then
    if v_scope.mode <> 'work' or v_scope.history_cutoff is null then return false; end if;
    perform 1 from private.context_turn_source_refs tr
      join private.context_turn_versions tv on tv.workspace_id = tr.workspace_id and tv.turn_version_id = tr.turn_version_id
      join private.context_conversations c on c.workspace_id = tv.workspace_id and c.conversation_id = tv.conversation_id
      where tr.workspace_id = p_workspace_id and tr.source_version_id = p_source_version_id
        and tv.principal_id = v_scope.principal_id and tv.committed_at <= v_scope.history_cutoff
        and c.state = 'active' and c.access_epoch = v_member.source_access_epoch for share of c;
    return found;
  elsif v_source.source_kind = 'memory' then
    if v_scope.mode <> 'work' then return false; end if;
    perform 1 from private.context_memory_source_refs mr
      join private.memory_entries me on me.workspace_id = mr.workspace_id and me.entry_id = mr.entry_id
      join private.memory_versions mv on mv.workspace_id = mr.workspace_id and mv.entry_id = mr.entry_id and mv.version_id = mr.version_id
      join private.memory_consent mc on mc.workspace_id = mr.workspace_id and mc.principal_id = mr.principal_id
      where mr.workspace_id = p_workspace_id and mr.source_version_id = p_source_version_id
        and mr.principal_id = v_scope.principal_id and me.state = 'active'
        and me.active_version_id = mv.version_id and me.access_epoch = v_member.source_access_epoch
        and mv.expires_at > statement_timestamp() and mc.enabled
        and mc.consent_epoch = v_scope.memory_consent_epoch for share of me, mc;
    return found;
  end if;
  return false;
end
$$;

create function private.claim_context_job(p_worker uuid, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_job public.assessment_orchestration_jobs%rowtype; v_pins public.assessment_pipeline_pins%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
begin
  if p_worker is null or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_LEASE' using errcode = 'P0001';
  end if;
  select j.* into v_job from public.assessment_orchestration_jobs j
   join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
   join public.assessment_pipeline_pins p on p.workspace_id = j.workspace_id and p.run_id = j.run_id
   join public.policy_revisions pr on pr.id = p.policy_revision_id and pr.state = 'approved'
   join public.assessment_policy_live_status ps on ps.policy_revision_id = pr.id and ps.status = 'active'
   join public.assessment_preflight_results pf on pf.workspace_id = j.workspace_id and pf.run_id = j.run_id
     and pf.is_winner and pf.disposition = 'allowed'
   join public.assessment_stage_results a on a.workspace_id = j.workspace_id and a.run_id = j.run_id
     and a.lane_id = j.lane_id and a.stage_generation = j.stage_generation and a.is_winner
     and a.disposition in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict')
   where j.job_kind = 'context'
     and (j.state = 'ready' or (j.state = 'leased' and j.lease_until < clock_timestamp()))
     and r.status in ('queued', 'running')
   order by j.ready_at, j.created_at, j.id
   limit 1 for update of j skip locked;
  if not found then return null; end if;
  update public.assessment_orchestration_jobs
     set state = 'leased', lease_owner = p_worker,
         lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
         fence = fence + 1, attempts = attempts + 1
   where workspace_id = v_job.workspace_id and id = v_job.id returning * into v_job;
  select * into v_pins from public.assessment_pipeline_pins p
   where p.workspace_id = v_job.workspace_id and p.run_id = v_job.run_id;
  select * into v_assessment from public.assessment_stage_results a
   where a.workspace_id = v_job.workspace_id and a.run_id = v_job.run_id
     and a.lane_id = v_job.lane_id and a.stage_generation = v_job.stage_generation and a.is_winner;
  insert into public.assessment_orchestration_events(workspace_id, run_id, job_id, lease_fence, event_type, actor_id)
  values (v_job.workspace_id, v_job.run_id, v_job.id, v_job.fence, 'claimed', p_worker);
  return jsonb_build_object('workspaceId', v_job.workspace_id, 'runId', v_job.run_id,
    'jobId', v_job.id, 'laneId', v_job.lane_id, 'stageGeneration', v_job.stage_generation,
    'fence', v_job.fence::text, 'inputDigest', v_pins.input_digest,
    'assessmentDigest', v_assessment.body_digest, 'policyRevisionId', v_pins.policy_revision_id,
    'taxonomyRevisionId', v_pins.taxonomy_revision_id);
end
$$;

create function private.freeze_context_scope(
  p_worker uuid, p_workspace_id uuid, p_run_id uuid, p_lane_id uuid,
  p_job_id uuid, p_fence bigint, p_scope_envelope jsonb, p_canonical_body bytea
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_job public.assessment_orchestration_jobs%rowtype;
  v_run public.runs%rowtype;
  v_pins public.assessment_pipeline_pins%rowtype;
  v_assessment public.assessment_stage_results%rowtype;
  v_membership public.memberships%rowtype;
  v_existing_scope private.context_scopes%rowtype;
  v_scope_body jsonb;
  v_scope_id uuid := gen_random_uuid();
  v_member jsonb;
  v_source jsonb;
  v_source_row private.context_source_versions%rowtype;
  v_source_version uuid;
  v_source_id uuid;
  v_representation uuid;
  v_source_kind text;
  v_ordinal integer;
  v_objective text;
  v_purpose text;
  v_mode text;
  v_lane_kind text;
  v_admission_class text;
  v_task_count integer := 0;
  v_task_scope_count integer := 0;
  v_policy_status text;
  v_cutoff timestamptz;
begin
  if p_scope_envelope is null or jsonb_typeof(p_scope_envelope) <> 'object'
     or p_canonical_body is null or octet_length(p_canonical_body) not between 1 and 32768 then
    raise exception 'INVALID_CONTEXT_SCOPE' using errcode = 'P0001';
  end if;
  v_scope_body := p_scope_envelope->'body';
  if v_scope_body is null or jsonb_typeof(v_scope_body) <> 'object'
     or p_scope_envelope->>'schemaVersion' is distinct from '1'
     or convert_from(p_canonical_body, 'UTF8')::jsonb is distinct from v_scope_body
     or encode(extensions.digest(p_canonical_body, 'sha256'), 'hex') <> p_scope_envelope->>'digest' then
    raise exception 'CONTEXT_SCOPE_DIGEST_MISMATCH' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs
   where workspace_id = p_workspace_id and id = p_run_id for update;
  if not found or v_run.status not in ('queued', 'running') then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_job from public.assessment_orchestration_jobs
   where workspace_id = p_workspace_id and id = p_job_id for update;
  if not found or v_job.run_id <> p_run_id or v_job.lane_id <> p_lane_id
     or v_job.job_kind <> 'context' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until < clock_timestamp() then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  select * into v_pins from public.assessment_pipeline_pins
   where workspace_id = p_workspace_id and run_id = p_run_id;
  select * into v_assessment from public.assessment_stage_results
   where workspace_id = p_workspace_id and run_id = p_run_id and lane_id = p_lane_id
     and stage_generation = v_job.stage_generation and is_winner;
  if not found or v_assessment.disposition not in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict')
     or v_assessment.body is null then raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001'; end if;
  if exists (
    with allowed_objectives as (
      select jsonb_array_elements_text(v_assessment.body#>'{decision,allowedIds}') as objective_id
       where v_assessment.body#>>'{decision,kind}' in ('proceed', 'proceed_with_assumption', 'partial', 'restrict')
      union
      select jsonb_array_elements_text(branch.value->'allowedIds') as objective_id
        from jsonb_array_elements(case when jsonb_typeof(v_assessment.body#>'{decision,branches}') = 'array'
          then v_assessment.body#>'{decision,branches}' else '[]'::jsonb end) as branch(value)
    )
    select 1 from jsonb_array_elements_text(v_scope_body->'admittedObjectiveIds') as admitted(objective_id)
     where not exists (select 1 from allowed_objectives allowed where allowed.objective_id = admitted.objective_id)
  ) then raise exception 'CONTEXT_OBJECTIVE_NOT_AUTHORIZED' using errcode = 'P0001'; end if;

  if v_scope_body->>'workspaceId' is distinct from p_workspace_id::text
     or v_scope_body->>'runId' is distinct from p_run_id::text
     or v_scope_body->>'laneId' is distinct from p_lane_id::text
     or v_scope_body->>'intakeDigest' is distinct from v_pins.input_digest
     or v_scope_body->>'assessmentDigest' is distinct from v_assessment.body_digest
     or v_scope_body->>'stageGeneration' is distinct from v_job.stage_generation::text
     or v_scope_body->>'policyRevision' is distinct from (select p.revision from public.policy_revisions p where p.id = v_pins.policy_revision_id) then
    raise exception 'CONTEXT_SCOPE_PIN_MISMATCH' using errcode = 'P0001';
  end if;
  v_mode := v_scope_body->>'mode';
  select l.kind into v_lane_kind from public.run_lanes l
   where l.workspace_id = p_workspace_id and l.run_id = p_run_id and l.id = p_lane_id;
  if v_lane_kind not in ('soul', 'noitra') or v_scope_body->>'lane' is distinct from v_lane_kind
     or (v_run.kind = 'work' and v_mode <> 'work')
     or (v_run.kind = 'war_soul' and (v_mode <> 'war_soul' or v_lane_kind <> 'soul'))
     or (v_run.kind = 'war_noitra' and (v_mode <> 'war_noitra' or v_lane_kind <> 'noitra')) then
    raise exception 'CONTEXT_MODE_MISMATCH' using errcode = 'P0001';
  end if;
  select * into v_membership from public.memberships m
   where m.workspace_id = p_workspace_id and m.user_id = v_run.user_id and m.state = 'active' for share;
  if not found or v_membership.epoch::text is distinct from v_scope_body->>'membershipEpoch'
     or v_scope_body->>'principalId' is distinct from v_run.user_id::text then
    raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001';
  end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_pins.policy_revision_id for share;
  if v_policy_status is distinct from 'active' then raise exception 'POLICY_REVOKED' using errcode = 'P0001'; end if;

  -- The job may be reclaimed after scope persistence but before pack publication.
  -- Reuse only the byte-identical immutable scope, and recheck every current purpose grant.
  select * into v_existing_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.run_id = p_run_id and s.lane_id = p_lane_id
     and s.stage_generation = v_job.stage_generation for update;
  if found then
    if v_existing_scope.principal_id <> v_run.user_id
       or v_existing_scope.membership_epoch <> v_membership.epoch
       or v_existing_scope.intake_digest is distinct from v_pins.input_digest
       or v_existing_scope.assessment_digest is distinct from v_assessment.body_digest
       or v_existing_scope.policy_revision_id is distinct from v_pins.policy_revision_id
       or v_existing_scope.scope_digest is distinct from p_scope_envelope->>'digest'
       or v_existing_scope.scope_body is distinct from v_scope_body
       or v_existing_scope.canonical_body is distinct from p_canonical_body then
      raise exception 'CONTEXT_SCOPE_CONFLICT' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from private.context_scope_members sm
      join private.context_scope_member_objectives so on so.workspace_id = sm.workspace_id
        and so.scope_id = sm.scope_id and so.scope_ordinal = sm.scope_ordinal
      join private.context_scope_member_purposes sp on sp.workspace_id = sm.workspace_id
        and sp.scope_id = sm.scope_id and sp.scope_ordinal = sm.scope_ordinal
        and sp.source_version_id = sm.source_version_id
      where sm.workspace_id = p_workspace_id and sm.scope_id = v_existing_scope.scope_id
        and not private.context_source_accessible(p_workspace_id, v_existing_scope.scope_id,
          sm.source_version_id, so.objective_id, sp.purpose)
    ) then
      raise exception 'CONTEXT_SOURCE_REVOKED' using errcode = 'P0001';
    end if;
    return v_existing_scope.scope_id;
  end if;

  v_cutoff := nullif(v_scope_body->>'historyCutoffUtc', '')::timestamptz;
  insert into private.context_scopes(workspace_id, scope_id, principal_id, run_id, lane_id,
    stage_generation, membership_epoch, mode, lane_kind, intake_digest, assessment_digest,
    policy_revision_id, scope_digest, scope_body, canonical_body, admission_reference_time,
    history_cutoff, memory_consent_epoch, external_policy_revision)
  values (p_workspace_id, v_scope_id, v_run.user_id, p_run_id, p_lane_id,
    v_job.stage_generation, v_membership.epoch, v_mode, v_lane_kind,
    v_pins.input_digest, v_assessment.body_digest, v_pins.policy_revision_id,
    p_scope_envelope->>'digest', v_scope_body, p_canonical_body,
    (v_scope_body->>'admissionReferenceTimeUtc')::timestamptz, v_cutoff,
    nullif(v_scope_body->>'memoryConsentEpoch', '')::bigint,
    nullif(v_scope_body->>'externalPolicyRevision', ''));

  for v_objective in select jsonb_array_elements_text(v_scope_body->'admittedObjectiveIds') loop
    insert into private.context_scope_objectives(workspace_id, scope_id, run_id, objective_id)
    values (p_workspace_id, v_scope_id, p_run_id, v_objective);
  end loop;

  for v_member, v_ordinal in
    select value, ordinality::integer - 1
      from jsonb_array_elements(v_scope_body->'members') with ordinality
  loop
    v_source := v_member->'source';
    v_source_version := (v_source->>'versionId')::uuid;
    v_source_id := (v_source->>'sourceId')::uuid;
    v_representation := (v_source->>'representationId')::uuid;
    v_source_kind := v_source->>'kind';
    v_admission_class := v_member->>'admissionClass';
    select * into v_source_row from private.context_source_versions s
     where s.workspace_id = p_workspace_id and s.source_version_id = v_source_version
       and s.source_id = v_source_id and s.source_kind = v_source_kind
       and s.representation_id = v_representation
       and s.representation_digest = v_source->>'representationDigest'
       and s.source_access_epoch = (v_source->>'accessEpoch')::bigint;
    if not found then raise exception 'CONTEXT_SOURCE_PIN_MISMATCH' using errcode = 'P0001'; end if;
    if (v_admission_class = 'task_input' and v_source_kind <> 'task')
       or (v_admission_class = 'attachment' and v_source_kind <> 'attachment')
       or (v_admission_class = 'history' and v_source_kind <> 'turn')
       or (v_admission_class = 'memory_opt_in' and v_source_kind <> 'memory')
       or (v_admission_class in ('external_common', 'external_admitted') and v_source_kind <> 'external') then
      raise exception 'CONTEXT_ADMISSION_CLASS_MISMATCH' using errcode = 'P0001';
    end if;

    if v_source_kind = 'task' then
      v_task_count := v_task_count + 1;
      if v_source_row.metadata->>'assessmentSourceId' is distinct from v_source->>'assessmentSourceId' then
        raise exception 'TASK_SOURCE_ALIAS_MISMATCH' using errcode = 'P0001';
      end if;
      if not exists (select 1 from private.context_task_source_refs t
        where t.workspace_id = p_workspace_id and t.source_version_id = v_source_version and t.input_id = v_run.input_id) then
        raise exception 'TASK_SOURCE_MISMATCH' using errcode = 'P0001';
      end if;
    elsif v_source_kind = 'attachment' then
      if not exists (
        select 1 from private.context_attachment_source_refs ar
        join private.attachments a on a.workspace_id = ar.workspace_id and a.id = ar.attachment_id
        join private.run_input_refs rir on rir.workspace_id = ar.workspace_id
          and rir.attachment_id = ar.attachment_id and rir.version_id = ar.artifact_version_id
        where ar.workspace_id = p_workspace_id and ar.source_version_id = v_source_version
          and ar.representation_id = v_representation and ar.representation_digest = v_source_row.representation_digest
          and a.state = 'ready' and a.access_epoch = v_source_row.source_access_epoch
          and rir.run_id = p_run_id and rir.user_id = v_run.user_id
      ) then raise exception 'CONTEXT_SOURCE_UNAVAILABLE' using errcode = 'P0001'; end if;
    elsif v_source_kind = 'turn' then
      if v_mode <> 'work' or v_cutoff is null or not exists (
        select 1 from private.context_turn_source_refs tr
        join private.context_turn_versions tv on tv.workspace_id = tr.workspace_id and tv.turn_version_id = tr.turn_version_id
        join private.context_conversations c on c.workspace_id = tv.workspace_id and c.conversation_id = tv.conversation_id
        where tr.workspace_id = p_workspace_id and tr.source_version_id = v_source_version
          and tv.principal_id = v_run.user_id and tv.committed_at <= v_cutoff
          and c.state = 'active' and c.access_epoch = v_source_row.source_access_epoch
      ) then raise exception 'HISTORY_SOURCE_UNAVAILABLE' using errcode = 'P0001'; end if;
    elsif v_source_kind = 'memory' then
      if v_mode <> 'work' or not exists (
        select 1 from private.context_memory_source_refs mr
        join private.memory_entries me on me.workspace_id = mr.workspace_id and me.entry_id = mr.entry_id
        join private.memory_versions mv on mv.workspace_id = mr.workspace_id and mv.entry_id = mr.entry_id and mv.version_id = mr.version_id
        join private.memory_consent mc on mc.workspace_id = mr.workspace_id and mc.principal_id = mr.principal_id
        where mr.workspace_id = p_workspace_id and mr.source_version_id = v_source_version
          and mr.principal_id = v_run.user_id and me.state = 'active' and me.active_version_id = mv.version_id
          and me.access_epoch = v_source_row.source_access_epoch and mv.expires_at > statement_timestamp()
          and mc.enabled and mc.consent_epoch = (v_scope_body->>'memoryConsentEpoch')::bigint
      ) then raise exception 'MEMORY_SOURCE_UNAVAILABLE' using errcode = 'P0001'; end if;
    elsif v_source_kind = 'external' then
      raise exception 'EXTERNAL_SCOPE_DISABLED' using errcode = 'P0001';
    else
      raise exception 'CONTEXT_SOURCE_KIND_UNSUPPORTED' using errcode = 'P0001';
    end if;

    insert into private.context_scope_members(workspace_id, scope_id, run_id, scope_ordinal,
      source_version_id, representation_id, representation_digest, source_access_epoch,
      principal_id, admission_class)
    values (p_workspace_id, v_scope_id, p_run_id, v_ordinal, v_source_version,
      v_representation, v_source_row.representation_digest, v_source_row.source_access_epoch,
      v_run.user_id, v_admission_class);
    for v_objective in select jsonb_array_elements_text(v_member->'visibleToObjectiveIds') loop
      insert into private.context_scope_member_objectives(workspace_id, scope_id, run_id,
        scope_ordinal, objective_id, source_version_id)
      values (p_workspace_id, v_scope_id, p_run_id, v_ordinal, v_objective, v_source_version);
    end loop;
    for v_purpose in select jsonb_array_elements_text(v_member->'purposes') loop
      insert into private.context_scope_member_purposes(workspace_id, scope_id, scope_ordinal,
        source_version_id, principal_id, grant_id, grant_epoch, purpose)
      values (p_workspace_id, v_scope_id, v_ordinal, v_source_version,
        v_run.user_id, (v_member->>'grantId')::uuid, (v_member->>'grantEpoch')::bigint, v_purpose);
    end loop;
    if v_source_kind = 'task' then
      select count(*) into v_task_scope_count from private.context_scope_member_objectives o
       where o.workspace_id = p_workspace_id and o.scope_id = v_scope_id and o.scope_ordinal = v_ordinal;
      if v_task_scope_count <> jsonb_array_length(v_scope_body->'admittedObjectiveIds')
         or not exists (select 1 from private.context_scope_member_purposes p
           where p.workspace_id = p_workspace_id and p.scope_id = v_scope_id
             and p.scope_ordinal = v_ordinal and p.purpose = 'retrieval') then
        raise exception 'TASK_SCOPE_INCOMPLETE' using errcode = 'P0001';
      end if;
    end if;
  end loop;
  if v_task_count <> 1 then raise exception 'TASK_SOURCE_REQUIRED' using errcode = 'P0001'; end if;
  return v_scope_id;
end
$$;

create function private.publish_context_pack(
  p_worker uuid, p_workspace_id uuid, p_run_id uuid, p_lane_id uuid,
  p_job_id uuid, p_fence bigint, p_pack_envelope jsonb,
  p_canonical_body bytea, p_reason_category text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job public.assessment_orchestration_jobs%rowtype;
  v_run public.runs%rowtype;
  v_scope private.context_scopes%rowtype;
  v_pins public.assessment_pipeline_pins%rowtype;
  v_membership public.memberships%rowtype;
  v_policy_status text;
  v_pack_body jsonb;
  v_pack_id uuid := gen_random_uuid();
  v_source jsonb;
  v_objective text;
  v_fragment jsonb;
  v_coverage jsonb;
  v_requirement text;
  v_ordinal integer;
  v_disposition text;
  v_seq bigint;
  v_run_status text;
  v_has_open_lanes boolean;
  v_source_version_id uuid;
  v_representation_id uuid;
  v_grant_row record;
begin
  if p_pack_envelope is null or jsonb_typeof(p_pack_envelope) <> 'object'
     or p_canonical_body is null or octet_length(p_canonical_body) not between 1 and 65536 then
    raise exception 'INVALID_CONTEXT_PACK' using errcode = 'P0001';
  end if;
  v_pack_body := p_pack_envelope->'body';
  if v_pack_body is null or jsonb_typeof(v_pack_body) <> 'object'
     or p_pack_envelope->>'schemaVersion' is distinct from '1'
     or convert_from(p_canonical_body, 'UTF8')::jsonb is distinct from v_pack_body
     or encode(extensions.digest(p_canonical_body, 'sha256'), 'hex') is distinct from p_pack_envelope->>'digest' then
    raise exception 'CONTEXT_PACK_DIGEST_MISMATCH' using errcode = 'P0001';
  end if;

  select * into v_run from public.runs
   where workspace_id = p_workspace_id and id = p_run_id for update;
  if not found or v_run.status not in ('queued', 'running') then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;
  select * into v_job from public.assessment_orchestration_jobs
   where workspace_id = p_workspace_id and id = p_job_id for update;
  if not found or v_job.run_id <> p_run_id or v_job.lane_id <> p_lane_id
     or v_job.job_kind <> 'context' or v_job.state <> 'leased'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until < clock_timestamp() then raise exception 'LEASE_LOST' using errcode = 'P0001'; end if;
  select * into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.run_id = p_run_id
     and s.lane_id = p_lane_id and s.stage_generation = v_job.stage_generation;
  if not found then raise exception 'CONTEXT_SCOPE_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_pins from public.assessment_pipeline_pins
   where workspace_id = p_workspace_id and run_id = p_run_id;
  if v_pack_body->>'schemaVersion' is distinct from '1'
     or v_pack_body->>'intakeDigest' is distinct from v_pins.input_digest
     or v_pack_body->>'assessmentDigest' is distinct from v_scope.assessment_digest
     or v_pack_body->>'scopeDigest' is distinct from v_scope.scope_digest
     or v_pack_body->>'lane' is distinct from v_scope.lane_kind
     or v_pack_body->>'policyRevision' is distinct from (select p.revision from public.policy_revisions p where p.id = v_scope.policy_revision_id)
     or coalesce(jsonb_typeof(v_pack_body->'sources'), '') <> 'array'
     or coalesce(jsonb_typeof(v_pack_body->'fragments'), '') <> 'array'
     or coalesce(jsonb_typeof(v_pack_body->'coverage'), '') <> 'array'
     or coalesce(jsonb_array_length(case when jsonb_typeof(v_pack_body->'sources') = 'array' then v_pack_body->'sources' else '[]'::jsonb end), 0) > 64
     or coalesce(jsonb_array_length(case when jsonb_typeof(v_pack_body->'fragments') = 'array' then v_pack_body->'fragments' else '[]'::jsonb end), 0) > 24
     or coalesce(jsonb_array_length(case when jsonb_typeof(v_pack_body->'coverage') = 'array' then v_pack_body->'coverage' else '[]'::jsonb end), 0) > 32 then
    raise exception 'CONTEXT_PACK_PIN_MISMATCH' using errcode = 'P0001';
  end if;
  v_disposition := v_pack_body->>'disposition';
  if v_disposition not in ('ready', 'partial', 'blocked', 'needs_segmented_plan')
     or (v_disposition = 'blocked' and (p_reason_category is null or p_reason_category !~ '^[A-Z][A-Z0-9_]{0,63}$'))
     or (v_disposition <> 'blocked' and p_reason_category is not null) then
    raise exception 'INVALID_CONTEXT_DISPOSITION' using errcode = 'P0001';
  end if;
  select s.status into v_policy_status from public.assessment_policy_live_status s
   where s.policy_revision_id = v_scope.policy_revision_id for share;
  if v_policy_status is distinct from 'active' then raise exception 'POLICY_REVOKED' using errcode = 'P0001'; end if;
  select * into v_membership from public.memberships m
   where m.workspace_id = p_workspace_id and m.user_id = v_scope.principal_id and m.state = 'active' for share;
  if not found or v_membership.epoch <> v_scope.membership_epoch then
    raise exception 'INPUT_ACCESS_REVOKED' using errcode = 'P0001';
  end if;
  if exists (select 1 from private.context_scope_revocations x
    where x.workspace_id = p_workspace_id and x.scope_id = v_scope.scope_id) then
    raise exception 'CONTEXT_SCOPE_REVOKED' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.assessment_stage_results a
    where a.workspace_id = p_workspace_id and a.run_id = p_run_id and a.lane_id = p_lane_id
      and a.stage_generation = v_job.stage_generation and a.is_winner
      and a.disposition in ('proceed', 'proceed_with_assumption', 'conditional', 'partial', 'restrict')) then
    raise exception 'ASSESSMENT_UNAVAILABLE' using errcode = 'P0001';
  end if;

  insert into private.context_packs(workspace_id, pack_id, run_id, lane_id,
    stage_generation, scope_id, assessment_digest, intake_digest, pack_digest,
    pack_body, canonical_body, disposition)
  values (p_workspace_id, v_pack_id, p_run_id, p_lane_id, v_job.stage_generation,
    v_scope.scope_id, v_scope.assessment_digest, v_scope.intake_digest,
    p_pack_envelope->>'digest', v_pack_body, p_canonical_body, v_disposition);

  for v_objective in select jsonb_array_elements_text(v_pack_body->'admittedObjectiveIds') loop
    if not exists (select 1 from private.context_scope_objectives o
      where o.workspace_id = p_workspace_id and o.scope_id = v_scope.scope_id and o.objective_id = v_objective) then
      raise exception 'CONTEXT_OBJECTIVE_OUT_OF_SCOPE' using errcode = 'P0001';
    end if;
    insert into private.context_pack_objectives(workspace_id, pack_id, scope_id, objective_id, objective_state)
    values (p_workspace_id, v_pack_id, v_scope.scope_id, v_objective,
      case when v_pack_body->'continuedObjectiveIds' ? v_objective then 'continued' else 'omitted' end);
  end loop;

  for v_source, v_ordinal in
    select value, ordinality::integer - 1 from jsonb_array_elements(v_pack_body->'sources') with ordinality
  loop
    v_source_version_id := (v_source->>'versionId')::uuid;
    v_representation_id := (v_source->>'representationId')::uuid;
    insert into private.context_pack_source_refs(workspace_id, pack_id, scope_id, source_ordinal,
      source_version_id, representation_id, representation_digest, source_access_epoch)
    values (p_workspace_id, v_pack_id, v_scope.scope_id, v_ordinal, v_source_version_id,
      v_representation_id, v_source->>'representationDigest', (v_source->>'accessEpoch')::bigint);
  end loop;

  -- Keep current-grant checks live through the transaction that publishes the pack.
  for v_grant_row in
    select g.workspace_id, g.grant_id
      from private.context_pack_source_refs pr
      join private.context_scope_members sm on sm.workspace_id = pr.workspace_id
        and sm.scope_id = v_scope.scope_id and sm.source_version_id = pr.source_version_id
      join private.context_scope_member_purposes sp on sp.workspace_id = sm.workspace_id
        and sp.scope_id = sm.scope_id and sp.scope_ordinal = sm.scope_ordinal
      join private.context_source_grants g on g.workspace_id = sp.workspace_id
        and g.source_version_id = sp.source_version_id and g.principal_id = v_scope.principal_id
        and g.grant_id = sp.grant_id and g.grant_epoch = sp.grant_epoch
     where pr.workspace_id = p_workspace_id and pr.pack_id = v_pack_id
       and g.active and (g.expires_at is null or g.expires_at > statement_timestamp())
       and sp.purpose = any(g.allowed_purposes)
     for share of g
  loop
    null;
  end loop;
  if exists (
    select 1 from private.context_pack_source_refs pr
    join private.context_scope_members sm on sm.workspace_id = pr.workspace_id
      and sm.scope_id = v_scope.scope_id and sm.source_version_id = pr.source_version_id
    where pr.workspace_id = p_workspace_id and pr.pack_id = v_pack_id
      and (not exists (select 1 from private.context_scope_member_purposes sp
        where sp.workspace_id = sm.workspace_id and sp.scope_id = sm.scope_id
          and sp.scope_ordinal = sm.scope_ordinal and sp.purpose = 'retrieval'
          and exists (select 1 from private.context_source_grants g
            where g.workspace_id = sp.workspace_id and g.source_version_id = sp.source_version_id
              and g.principal_id = v_scope.principal_id and g.grant_id = sp.grant_id
              and g.grant_epoch = sp.grant_epoch and g.active
              and 'retrieval' = any(g.allowed_purposes)
              and (g.expires_at is null or g.expires_at > statement_timestamp())))
        or (sm.admission_class = 'attachment' and not exists (
          select 1 from private.context_attachment_source_refs ar
          join private.attachments a on a.workspace_id = ar.workspace_id and a.id = ar.attachment_id
          where ar.workspace_id = pr.workspace_id and ar.source_version_id = pr.source_version_id
            and a.state = 'ready' and a.access_epoch = sm.source_access_epoch))
        or (sm.admission_class = 'history' and not exists (
          select 1 from private.context_turn_source_refs tr
          join private.context_turn_versions tv on tv.workspace_id = tr.workspace_id and tv.turn_version_id = tr.turn_version_id
          join private.context_conversations c on c.workspace_id = tv.workspace_id and c.conversation_id = tv.conversation_id
          where tr.workspace_id = pr.workspace_id and tr.source_version_id = pr.source_version_id
            and c.state = 'active' and c.access_epoch = sm.source_access_epoch and tv.committed_at <= v_scope.history_cutoff))
        or (sm.admission_class = 'memory_opt_in' and not exists (
          select 1 from private.context_memory_source_refs mr
          join private.memory_entries me on me.workspace_id = mr.workspace_id and me.entry_id = mr.entry_id
          join private.memory_consent mc on mc.workspace_id = mr.workspace_id and mc.principal_id = mr.principal_id
          where mr.workspace_id = pr.workspace_id and mr.source_version_id = pr.source_version_id
            and me.state = 'active' and me.access_epoch = sm.source_access_epoch
            and mc.enabled and mc.consent_epoch = v_scope.memory_consent_epoch))
      )
  ) then raise exception 'CONTEXT_SOURCE_REVOKED' using errcode = 'P0001'; end if;

  for v_coverage in select value from jsonb_array_elements(v_pack_body->'coverage') loop
    insert into private.context_pack_coverage(workspace_id, pack_id, requirement_id,
      objective_id, mandatory, state, reason_codes)
    values (p_workspace_id, v_pack_id, v_coverage->>'requirementId', v_coverage->>'objectiveId',
      (v_coverage->>'mandatory')::boolean, v_coverage->>'state',
      array(select jsonb_array_elements_text(v_coverage->'reasonCodes')));
  end loop;

  for v_fragment in select value from jsonb_array_elements(v_pack_body->'fragments') loop
    insert into private.context_pack_fragments(workspace_id, pack_id, scope_id, fragment_id,
      source_version_id, representation_id, payload_digest, locator_kind, start_byte, end_byte,
      chunk_id, media_id, byte_length, trust, locator)
    values (p_workspace_id, v_pack_id, v_scope.scope_id, v_fragment->>'fragmentId',
      (v_fragment->>'sourceVersionId')::uuid, (v_fragment->>'representationId')::uuid,
      v_fragment->>'payloadDigest', v_fragment#>>'{locator,kind}',
      nullif(v_fragment#>>'{locator,span,startByte}', '')::bigint,
      nullif(v_fragment#>>'{locator,span,endByte}', '')::bigint,
      case when v_fragment#>>'{locator,kind}' = 'text' then (v_fragment#>>'{locator,locationRef}')::uuid else null end,
      case when v_fragment#>>'{locator,kind}' = 'raster' then (v_fragment#>>'{locator,locationRef}')::uuid else null end,
      (v_fragment->>'byteLength')::integer, v_fragment->>'trust', v_fragment->'locator');
    for v_objective in select jsonb_array_elements_text(v_fragment->'visibleToObjectiveIds') loop
      insert into private.context_pack_fragment_objectives(workspace_id, pack_id, scope_id,
        fragment_id, source_version_id, objective_id)
      values (p_workspace_id, v_pack_id, v_scope.scope_id, v_fragment->>'fragmentId',
        (v_fragment->>'sourceVersionId')::uuid, v_objective);
    end loop;
    for v_requirement in select jsonb_array_elements_text(v_fragment->'requiredForIds') loop
      for v_coverage in select c.value from jsonb_array_elements(v_pack_body->'coverage') c(value)
        where c.value->>'requirementId' = v_requirement
      loop
        insert into private.context_pack_fragment_requirements(workspace_id, pack_id,
          fragment_id, requirement_id, objective_id)
        values (p_workspace_id, v_pack_id, v_fragment->>'fragmentId', v_requirement,
          v_coverage->>'objectiveId');
      end loop;
    end loop;
  end loop;

  update public.assessment_orchestration_jobs set state = 'completed', lease_owner = null, lease_until = null
   where workspace_id = p_workspace_id and id = p_job_id;
  if v_disposition = 'blocked' then
    update public.jobs set state = 'cancelled', gate_state = 'blocked', lease_owner = null, lease_until = null
     where workspace_id = p_workspace_id and run_id = p_run_id and lane_id = p_lane_id and state in ('ready', 'leased');
    update public.run_lanes set status = 'cancelled'
     where workspace_id = p_workspace_id and run_id = p_run_id and id = p_lane_id and status = 'queued';
  else
    insert into private.context_handoff_outbox(workspace_id, run_id, lane_id, stage_generation, pack_id, event_type)
    values (p_workspace_id, p_run_id, p_lane_id, v_job.stage_generation, v_pack_id,
      case v_disposition when 'partial' then 'planning_partial'
        when 'needs_segmented_plan' then 'planning_segmented' else 'planning_ready' end);
  end if;
  select exists (select 1 from public.run_lanes l where l.workspace_id = p_workspace_id
    and l.run_id = p_run_id and l.status in ('queued', 'running')) into v_has_open_lanes;
  v_run_status := case when v_has_open_lanes or v_disposition <> 'blocked' then 'running' else 'incomplete' end;
  update public.runs set status = v_run_status, status_version = status_version + 1,
    updated_at = clock_timestamp() where workspace_id = p_workspace_id and id = p_run_id;
  select coalesce(max(e.seq), 0) + 1 into v_seq from public.run_events e
   where e.workspace_id = p_workspace_id and e.run_id = p_run_id;
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace_id, p_run_id, v_seq, 'ContextPackCompleted',
    jsonb_build_object('schemaVersion', 1, 'runId', p_run_id, 'seq', v_seq,
      'stageDisposition', v_disposition, 'reasonCategory', p_reason_category));
  return jsonb_build_object('runId', p_run_id, 'laneId', p_lane_id, 'packId', v_pack_id,
    'disposition', v_disposition, 'status', v_run_status);
end
$$;

create function private.record_context_citation(
  p_worker uuid, p_workspace_id uuid, p_pack_id uuid, p_fragment_id text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_pack private.context_packs%rowtype;
  v_fragment private.context_pack_fragments%rowtype;
  v_scope private.context_scopes%rowtype;
  v_citation_id text;
  v_locator jsonb;
  v_digest text;
begin
  select * into v_pack from private.context_packs p
   where p.workspace_id = p_workspace_id and p.pack_id = p_pack_id and p.is_winner;
  if not found then raise exception 'CONTEXT_PACK_UNAVAILABLE' using errcode = 'P0001'; end if;
  select * into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.scope_id = v_pack.scope_id;
  if not found or exists (select 1 from private.context_scope_revocations r
    where r.workspace_id = p_workspace_id and r.scope_id = v_scope.scope_id) then
    raise exception 'CONTEXT_SCOPE_REVOKED' using errcode = 'P0001';
  end if;
  select * into v_fragment from private.context_pack_fragments f
   where f.workspace_id = p_workspace_id and f.pack_id = p_pack_id and f.fragment_id = p_fragment_id;
  if not found then raise exception 'CONTEXT_FRAGMENT_UNAVAILABLE' using errcode = 'P0001'; end if;
  if not exists (
    select 1 from private.context_pack_fragment_objectives fo
     where fo.workspace_id = p_workspace_id and fo.pack_id = p_pack_id
       and fo.fragment_id = p_fragment_id
       and private.context_source_accessible(p_workspace_id, v_scope.scope_id,
         v_fragment.source_version_id, fo.objective_id, 'citation')
  ) then raise exception 'CITATION_ACCESS_REVOKED' using errcode = 'P0001'; end if;

  v_locator := v_fragment.locator - 'locationRef';
  v_digest := encode(extensions.digest(convert_to(v_pack.pack_digest || ':' || p_fragment_id || ':' || v_fragment.payload_digest, 'UTF8'), 'sha256'), 'hex');
  select c.citation_id into v_citation_id from private.context_citations c
   where c.workspace_id = p_workspace_id and c.pack_id = p_pack_id and c.fragment_id = p_fragment_id;
  if v_citation_id is null then
    v_citation_id := gen_random_uuid()::text;
    insert into private.context_citations(workspace_id, citation_id, pack_id, source_version_id,
      fragment_id, display_locator, citation_digest)
    values (p_workspace_id, v_citation_id, p_pack_id, v_fragment.source_version_id,
      p_fragment_id, v_locator, v_digest)
    on conflict (workspace_id, pack_id, fragment_id) where fragment_id is not null do nothing;
    select c.citation_id into v_citation_id from private.context_citations c
     where c.workspace_id = p_workspace_id and c.pack_id = p_pack_id and c.fragment_id = p_fragment_id;
  end if;
  return jsonb_build_object('citationId', v_citation_id, 'packId', p_pack_id,
    'sourceVersionId', v_fragment.source_version_id, 'locator', v_locator, 'digest', v_digest);
end
$$;

create function private.get_context_citation(
  p_actor uuid, p_workspace_id uuid, p_run_id uuid, p_citation_id text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_citation private.context_citations%rowtype; v_scope private.context_scopes%rowtype;
  v_run public.runs%rowtype; v_member public.memberships%rowtype;
begin
  select * into v_run from public.runs r where r.workspace_id = p_workspace_id and r.id = p_run_id;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select * into v_member from public.memberships m where m.workspace_id = p_workspace_id
    and m.user_id = p_actor and m.state = 'active';
  if not found or p_actor is distinct from v_run.user_id then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select * into v_citation from private.context_citations c where c.workspace_id = p_workspace_id
    and c.citation_id = p_citation_id;
  if not found or not exists (select 1 from private.context_packs p where p.workspace_id = p_workspace_id
      and p.pack_id = v_citation.pack_id and p.run_id = p_run_id and p.is_winner) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;
  select * into v_scope from private.context_scopes s where s.workspace_id = p_workspace_id
    and s.scope_id = (select p.scope_id from private.context_packs p where p.workspace_id = p_workspace_id and p.pack_id = v_citation.pack_id);
  if not found or v_scope.principal_id <> p_actor or v_scope.membership_epoch <> v_member.epoch
     or exists (select 1 from private.context_scope_revocations r where r.workspace_id = p_workspace_id and r.scope_id = v_scope.scope_id)
     or not exists (
       select 1 from private.context_pack_fragment_objectives fo
        where fo.workspace_id = p_workspace_id and fo.pack_id = v_citation.pack_id
          and fo.fragment_id = v_citation.fragment_id
          and private.context_source_accessible(p_workspace_id, v_scope.scope_id,
            v_citation.source_version_id, fo.objective_id, 'citation')
     ) then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  return jsonb_build_object('schemaVersion', 1, 'citationId', v_citation.citation_id,
    'packId', v_citation.pack_id, 'sourceVersionId', v_citation.source_version_id,
    'locator', v_citation.display_locator, 'digest', v_citation.citation_digest);
end
$$;

revoke all on function private.claim_context_job(uuid, integer) from public, anon, authenticated;
revoke all on function private.freeze_context_scope(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea) from public, anon, authenticated;
revoke all on function private.publish_context_pack(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text) from public, anon, authenticated;
revoke all on function private.record_context_citation(uuid, uuid, uuid, text) from public, anon, authenticated;
revoke all on function private.get_context_citation(uuid, uuid, uuid, text) from public, anon, authenticated;
alter function private.claim_context_job(uuid, integer) owner to noitra_rpc_owner;
alter function private.freeze_context_scope(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea) owner to noitra_rpc_owner;
alter function private.publish_context_pack(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text) owner to noitra_rpc_owner;
alter function private.record_context_citation(uuid, uuid, uuid, text) owner to noitra_rpc_owner;
alter function private.get_context_citation(uuid, uuid, uuid, text) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.claim_context_job(uuid, integer) to noitra_worker;
grant execute on function private.freeze_context_scope(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea) to noitra_worker;
grant execute on function private.publish_context_pack(uuid, uuid, uuid, uuid, uuid, bigint, jsonb, bytea, text) to noitra_worker;
grant execute on function private.record_context_citation(uuid, uuid, uuid, text) to noitra_worker;
grant execute on function private.get_context_citation(uuid, uuid, uuid, text) to noitra_web;
reset role;
grant select, insert on private.context_handoff_outbox to noitra_rpc_owner;
