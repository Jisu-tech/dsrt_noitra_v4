-- Add Groq's exact public model inventory as an identity-only owner review source.
-- This remains separate from route facts, capabilities, tariffs, and send authority.
begin;
set local role noitra_rpc_owner;

create or replace function private.list_registry_model_identity_candidates_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_scan record;
  v_candidate_count integer;
  v_identity_count integer;
  v_candidate_set_digest text;
  v_entries jsonb;
  v_review public.registry_model_identity_reviews%rowtype;
begin
  if p_actor_id is null or p_workspace_id is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships membership
    join public.workspaces workspace on workspace.id = membership.workspace_id
    where membership.workspace_id = p_workspace_id and membership.user_id = p_actor_id
      and membership.role = 'owner' and membership.state = 'active' and workspace.state = 'active'
  ) then
    raise exception 'REGISTRY_IDENTITY_REVIEW_FORBIDDEN' using errcode = 'P0001';
  end if;

  select completion.sync_job_id, completion.scan_fence, completion.provider_id,
      completion.source_scope_digest, completion.source_digest, completion.completed_at,
      manifest.id as manifest_id, manifest.source_key, manifest.response_schema_revision
    into v_scan
    from public.registry_scan_completions completion
    cross join lateral unnest(completion.manifest_ids) manifest_id(id)
    join public.registry_source_manifests manifest on manifest.id = manifest_id.id
      and manifest.provider_id = completion.provider_id and manifest.approval_state = 'approved'
      and manifest.credential_role is null
    where ((manifest.source_key = 'openrouter.public-models' and manifest.response_schema_revision = 'openrouter.models.v1') or (manifest.source_key = 'groq.public-models' and manifest.response_schema_revision = 'groq.public-models.html.v1'))
    order by completion.completed_at desc, completion.sync_job_id desc limit 1;

  if not found then
    return jsonb_build_object('schemaVersion', 1, 'workspaceId', p_workspace_id,
      'status', 'unavailable', 'scan', null, 'entries', '[]'::jsonb, 'routeAuthorityGranted', false);
  end if;

  select count(*)::integer, count(distinct candidate.model_id)::integer,
      encode(extensions.digest(convert_to(coalesce(string_agg(candidate.candidate_digest, E'\n' order by candidate.model_id), ''), 'UTF8'), 'sha256'), 'hex'),
      coalesce(jsonb_agg(jsonb_build_object('modelId', candidate.model_id,
        'displayName', candidate.candidate->>'displayName', 'lifecycle', candidate.candidate->>'lifecycle',
        'candidateDigest', candidate.candidate_digest, 'evidence', candidate.candidate->'evidence')
        order by candidate.model_id), '[]'::jsonb)
    into v_candidate_count, v_identity_count, v_candidate_set_digest, v_entries
    from public.registry_model_inventory_candidates candidate
    where candidate.sync_job_id = v_scan.sync_job_id and candidate.scan_fence = v_scan.scan_fence
      and candidate.provider_id = v_scan.provider_id and candidate.source_manifest_id = v_scan.manifest_id;

  if v_candidate_count < 1 or v_candidate_count > 10000 or v_identity_count <> v_candidate_count then
    raise exception 'REGISTRY_IDENTITY_CANDIDATE_SET_INVALID' using errcode = 'P0001';
  end if;

  select * into v_review from public.registry_model_identity_reviews review
    where review.sync_job_id = v_scan.sync_job_id and review.scan_fence = v_scan.scan_fence
      and review.source_manifest_id = v_scan.manifest_id;
  return jsonb_build_object('schemaVersion', 1, 'workspaceId', p_workspace_id,
    'status', case when found then 'reviewed' else 'pending' end,
    'scan', jsonb_build_object('syncJobId', v_scan.sync_job_id, 'scanFence', v_scan.scan_fence::text,
      'manifestId', v_scan.manifest_id, 'sourceKey', v_scan.source_key,
      'parserRevision', v_scan.response_schema_revision, 'sourceDigest', v_scan.source_digest,
      'candidateSetDigest', v_candidate_set_digest, 'candidateCount', v_candidate_count,
      'identityCount', v_identity_count, 'completedAtUtc', v_scan.completed_at,
      'reviewedAtUtc', case when found then v_review.reviewed_at else null end),
    'entries', v_entries, 'routeAuthorityGranted', false);
end
$$;

create or replace function private.review_registry_model_identity_candidates_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid, p_job_id uuid, p_fence bigint, p_manifest_id uuid,
  p_candidate_count integer, p_candidate_set_digest text, p_confirmation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_scan record;
  v_actual_count integer;
  v_actual_digest text;
  v_review public.registry_model_identity_reviews%rowtype;
  v_review_evidence_digest text;
  v_receipt jsonb;
begin
  if p_actor_id is null or p_workspace_id is null or p_job_id is null or p_fence is null or p_fence < 1
     or p_manifest_id is null or p_candidate_count is null or p_candidate_count not between 1 and 10000
     or coalesce(p_candidate_set_digest, '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_confirmation, '') <> 'I_REVIEWED_ALL_MODEL_IDENTITY_CANDIDATES' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships membership
    join public.workspaces workspace on workspace.id = membership.workspace_id
    where membership.workspace_id = p_workspace_id and membership.user_id = p_actor_id
      and membership.role = 'owner' and membership.state = 'active' and workspace.state = 'active'
  ) then
    raise exception 'REGISTRY_IDENTITY_REVIEW_FORBIDDEN' using errcode = 'P0001';
  end if;

  select completion.sync_job_id, completion.scan_fence, completion.provider_id,
      completion.source_scope_digest, completion.source_digest, completion.completed_at,
      manifest.id as manifest_id, manifest.source_key, manifest.response_schema_revision
    into v_scan
    from public.registry_scan_completions completion
    cross join lateral unnest(completion.manifest_ids) manifest_id(id)
    join public.registry_source_manifests manifest on manifest.id = manifest_id.id
      and manifest.provider_id = completion.provider_id and manifest.approval_state = 'approved'
      and manifest.credential_role is null
    where completion.sync_job_id = p_job_id and completion.scan_fence = p_fence
      and manifest.id = p_manifest_id
      and ((manifest.source_key = 'openrouter.public-models' and manifest.response_schema_revision = 'openrouter.models.v1') or (manifest.source_key = 'groq.public-models' and manifest.response_schema_revision = 'groq.public-models.html.v1'));
  if not found then raise exception 'REGISTRY_IDENTITY_REVIEW_NOT_READY' using errcode = 'P0001'; end if;

  if exists (
    select 1 from (
      select completion.sync_job_id, completion.scan_fence, completion.completed_at
      from public.registry_scan_completions completion
      cross join lateral unnest(completion.manifest_ids) manifest_id(id)
      join public.registry_source_manifests manifest on manifest.id = manifest_id.id
        and manifest.provider_id = completion.provider_id and manifest.approval_state = 'approved'
        and manifest.credential_role is null
      where ((manifest.source_key = 'openrouter.public-models' and manifest.response_schema_revision = 'openrouter.models.v1') or (manifest.source_key = 'groq.public-models' and manifest.response_schema_revision = 'groq.public-models.html.v1'))
      order by completion.completed_at desc, completion.sync_job_id desc limit 1
    ) latest where latest.sync_job_id <> p_job_id or latest.scan_fence <> p_fence
  ) then raise exception 'REGISTRY_IDENTITY_REVIEW_STALE' using errcode = 'P0001'; end if;

  select count(*)::integer,
      encode(extensions.digest(convert_to(coalesce(string_agg(candidate.candidate_digest, E'\n' order by candidate.model_id), ''), 'UTF8'), 'sha256'), 'hex')
    into v_actual_count, v_actual_digest
    from public.registry_model_inventory_candidates candidate
    where candidate.sync_job_id = p_job_id and candidate.scan_fence = p_fence
      and candidate.provider_id = v_scan.provider_id and candidate.source_manifest_id = p_manifest_id;
  if v_actual_count <> p_candidate_count or v_actual_digest <> p_candidate_set_digest then
    raise exception 'REGISTRY_IDENTITY_REVIEW_CANDIDATE_SET_MISMATCH' using errcode = 'P0001';
  end if;

  select * into v_review from public.registry_model_identity_reviews review
    where review.sync_job_id = p_job_id and review.scan_fence = p_fence and review.source_manifest_id = p_manifest_id;
  if found then
    return jsonb_build_object('schemaVersion', 1, 'status', 'already_reviewed',
      'syncJobId', p_job_id, 'scanFence', p_fence::text, 'sourceManifestId', p_manifest_id,
      'candidateCount', v_review.candidate_count, 'identityCount', v_review.identity_count,
      'candidateSetDigest', v_review.candidate_set_digest, 'decisionDigest', v_review.decision_digest,
      'routeAuthorityGranted', false);
  end if;

  v_review_evidence_digest := encode(extensions.digest(convert_to(jsonb_build_object(
    'schemaVersion', 1, 'reviewType', 'provider_model_identity_only', 'workspaceId', p_workspace_id,
    'reviewerId', p_actor_id, 'syncJobId', p_job_id, 'scanFence', p_fence::text,
    'sourceManifestId', p_manifest_id, 'candidateCount', p_candidate_count,
    'candidateSetDigest', p_candidate_set_digest,
    'confirmation', 'I_REVIEWED_ALL_MODEL_IDENTITY_CANDIDATES',
    'authority', 'candidate_only_no_route_authority'
  )::text, 'UTF8'), 'sha256'), 'hex');
  v_receipt := private.review_registry_model_identity_candidates_v1(
    p_job_id, p_fence, p_manifest_id, p_candidate_count, p_candidate_set_digest,
    v_review_evidence_digest, p_actor_id, 'OWNER_CONFIRMED_IDENTITY_ONLY');
  return jsonb_build_object('schemaVersion', 1, 'status', 'reviewed',
    'syncJobId', p_job_id, 'scanFence', p_fence::text, 'sourceManifestId', p_manifest_id,
    'candidateCount', p_candidate_count, 'identityCount', v_receipt->'identityCount',
    'candidateSetDigest', p_candidate_set_digest, 'decisionDigest', v_receipt->'decisionDigest',
    'routeAuthorityGranted', false);
end
$$;

create or replace function private.review_registry_model_identity_candidate_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid, p_sync_job_id uuid, p_scan_fence bigint,
  p_source_manifest_id uuid, p_model_id text, p_candidate_digest text, p_confirmation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_scan record;
  v_candidate public.registry_model_inventory_candidates%rowtype;
  v_evidence jsonb;
  v_model_identity_id uuid;
  v_review public.registry_model_identity_candidate_reviews%rowtype;
  v_evidence_digest text;
  v_decision_digest text;
begin
  if p_actor_id is null or p_workspace_id is null or p_sync_job_id is null
    or p_scan_fence is null or p_scan_fence < 1 or p_source_manifest_id is null
    or coalesce(p_model_id, '') = '' or length(p_model_id) > 512
    or p_model_id ~ '[[:cntrl:][:space:]]'
    or coalesce(p_candidate_digest, '') !~ '^[0-9a-f]{64}$'
    or coalesce(p_confirmation, '') <> 'I_REVIEWED_THIS_MODEL_IDENTITY' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships membership
    join public.workspaces workspace on workspace.id = membership.workspace_id
    where membership.workspace_id = p_workspace_id and membership.user_id = p_actor_id
      and membership.role = 'owner' and membership.state = 'active' and workspace.state = 'active'
  ) then raise exception 'REGISTRY_IDENTITY_REVIEW_FORBIDDEN' using errcode = 'P0001'; end if;

  select completion.sync_job_id, completion.scan_fence, completion.provider_id,
      completion.source_scope_digest, manifest.id as manifest_id,
      manifest.response_schema_revision
    into v_scan
    from public.registry_scan_completions completion
    join public.registry_source_manifests manifest
      on manifest.id = any(completion.manifest_ids)
      and manifest.provider_id = completion.provider_id
      and manifest.coverage_scope_digest = completion.source_scope_digest
      and manifest.approval_state = 'approved' and manifest.credential_role is null
    where completion.sync_job_id = p_sync_job_id and completion.scan_fence = p_scan_fence
      and manifest.id = p_source_manifest_id
      and ((manifest.source_key = 'openrouter.public-models' and manifest.response_schema_revision = 'openrouter.models.v1') or (manifest.source_key = 'groq.public-models' and manifest.response_schema_revision = 'groq.public-models.html.v1'));
  if not found then raise exception 'REGISTRY_IDENTITY_REVIEW_NOT_READY' using errcode = 'P0001'; end if;
  if exists (
    select 1 from (
      select completion.sync_job_id, completion.scan_fence
      from public.registry_scan_completions completion
      join lateral unnest(completion.manifest_ids) manifest_id(id) on true
      join public.registry_source_manifests manifest on manifest.id = manifest_id.id
        and manifest.provider_id = completion.provider_id
        and manifest.coverage_scope_digest = completion.source_scope_digest
        and manifest.approval_state = 'approved' and manifest.credential_role is null
      where ((manifest.source_key = 'openrouter.public-models' and manifest.response_schema_revision = 'openrouter.models.v1') or (manifest.source_key = 'groq.public-models' and manifest.response_schema_revision = 'groq.public-models.html.v1'))
      order by completion.completed_at desc, completion.sync_job_id desc limit 1
    ) latest where latest.sync_job_id <> p_sync_job_id or latest.scan_fence <> p_scan_fence
  ) then raise exception 'REGISTRY_IDENTITY_REVIEW_STALE' using errcode = 'P0001'; end if;

  select * into v_candidate from public.registry_model_inventory_candidates candidate
    where candidate.sync_job_id = p_sync_job_id and candidate.scan_fence = p_scan_fence
      and candidate.provider_id = v_scan.provider_id and candidate.source_manifest_id = p_source_manifest_id
      and candidate.model_id = p_model_id and candidate.candidate_digest = p_candidate_digest;
  if not found or v_candidate.source_scope_digest <> v_scan.source_scope_digest
    or v_candidate.parser_revision <> v_scan.response_schema_revision
    or v_candidate.candidate_digest <> encode(extensions.digest(convert_to(v_candidate.candidate::text, 'UTF8'), 'sha256'), 'hex')
    or coalesce(v_candidate.candidate->>'lifecycle', 'unknown') not in ('active', 'unknown')
    or jsonb_typeof(v_candidate.candidate->'evidence') is distinct from 'array' then
    raise exception 'REGISTRY_IDENTITY_REVIEW_CANDIDATE_INVALID' using errcode = 'P0001';
  end if;
  if jsonb_array_length(v_candidate.candidate->'evidence') not between 1 and 8 then
    raise exception 'REGISTRY_IDENTITY_REVIEW_CANDIDATE_INVALID' using errcode = 'P0001';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_candidate.id::text, 1742));

  for v_evidence in select value from jsonb_array_elements(v_candidate.candidate->'evidence') loop
    if not exists (
      select 1 from public.registry_observations observation
      join public.registry_staging_pages page on page.observation_id = observation.id
      where observation.id = (v_evidence->>'observationId')::uuid
        and observation.provider_id = v_candidate.provider_id
        and observation.source_manifest_id = v_candidate.source_manifest_id
        and observation.scope_digest = v_candidate.source_scope_digest
        and observation.source_type = 'inventory' and observation.coverage_status = 'complete'
        and observation.captured_payload_digest = v_evidence->>'responseDigest'
        and observation.verified_uri = v_evidence->>'verifiedUri'
        and observation.fetched_at = (v_evidence->>'fetchedAtUtc')::timestamptz
        and page.sync_job_id = v_candidate.sync_job_id and page.fence = v_candidate.scan_fence
        and page.source_manifest_id = v_candidate.source_manifest_id
        and page.response_digest = observation.captured_payload_digest
    ) then raise exception 'REGISTRY_REVIEW_CANDIDATE_EVIDENCE_INVALID' using errcode = 'P0001'; end if;
  end loop;

  select * into v_review from public.registry_model_identity_candidate_reviews review
    where review.candidate_id = v_candidate.id;
  if found then
    if v_review.candidate_digest <> v_candidate.candidate_digest
      or v_review.model_id <> v_candidate.model_id then
      raise exception 'REGISTRY_IDENTITY_REVIEW_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion', 1, 'status', 'already_reviewed',
      'syncJobId', p_sync_job_id, 'scanFence', p_scan_fence::text,
      'sourceManifestId', p_source_manifest_id, 'modelId', p_model_id,
      'candidateDigest', p_candidate_digest, 'decisionDigest', v_review.decision_digest,
      'routeAuthorityGranted', false);
  end if;

  v_evidence_digest := encode(extensions.digest(convert_to(jsonb_build_object(
    'schemaVersion', 1, 'reviewType', 'selected_provider_model_identity',
    'workspaceId', p_workspace_id, 'reviewerId', p_actor_id,
    'syncJobId', p_sync_job_id, 'scanFence', p_scan_fence::text,
    'sourceManifestId', p_source_manifest_id, 'modelId', p_model_id,
    'candidateDigest', p_candidate_digest,
    'confirmation', 'I_REVIEWED_THIS_MODEL_IDENTITY',
    'authority', 'selected_identity_only_no_route_authority'
  )::text, 'UTF8'), 'sha256'), 'hex');
  v_decision_digest := encode(extensions.digest(convert_to(jsonb_build_object(
    'schemaVersion', 1, 'workspaceId', p_workspace_id, 'reviewerId', p_actor_id,
    'candidateId', v_candidate.id, 'providerId', v_candidate.provider_id,
    'modelId', p_model_id, 'candidateDigest', p_candidate_digest,
    'sourceScopeDigest', v_candidate.source_scope_digest,
    'reviewEvidenceDigest', v_evidence_digest,
    'authority', 'selected_identity_only_no_route_authority'
  )::text, 'UTF8'), 'sha256'), 'hex');

  insert into public.provider_model_identities(provider_id, family_id, provider_model_id)
    values(v_candidate.provider_id, null, v_candidate.model_id)
    on conflict(provider_id, provider_model_id) do nothing;
  select identity.id into v_model_identity_id from public.provider_model_identities identity
    where identity.provider_id = v_candidate.provider_id and identity.provider_model_id = v_candidate.model_id;
  if v_model_identity_id is null then raise exception 'REGISTRY_IDENTITY_REVIEW_CONFLICT' using errcode = 'P0001'; end if;
  insert into public.registry_model_identity_evidence(provider_id, model_identity_id, candidate_id,
    sync_job_id, scan_fence, observation_id, candidate_digest)
    select v_candidate.provider_id, v_model_identity_id, v_candidate.id, v_candidate.sync_job_id,
      v_candidate.scan_fence, (evidence->>'observationId')::uuid, v_candidate.candidate_digest
    from jsonb_array_elements(v_candidate.candidate->'evidence') evidence_items(evidence)
    on conflict(candidate_id, observation_id) do nothing;
  insert into public.registry_model_identity_candidate_reviews(candidate_id, workspace_id,
    reviewer_id, sync_job_id, scan_fence, provider_id, source_manifest_id, source_scope_digest,
    model_id, candidate_digest, review_evidence_digest, decision_digest)
  values(v_candidate.id, p_workspace_id, p_actor_id, p_sync_job_id, p_scan_fence,
    v_candidate.provider_id, p_source_manifest_id, v_candidate.source_scope_digest,
    p_model_id, p_candidate_digest, v_evidence_digest, v_decision_digest);
  return jsonb_build_object('schemaVersion', 1, 'status', 'reviewed',
    'syncJobId', p_sync_job_id, 'scanFence', p_scan_fence::text,
    'sourceManifestId', p_source_manifest_id, 'modelId', p_model_id,
    'candidateDigest', p_candidate_digest, 'decisionDigest', v_decision_digest,
    'routeAuthorityGranted', false);
end
$$;

reset role;
commit;
