-- Owner-authenticated review makes exact provider model identities usable without
-- turning a public model inventory into endpoint, tariff, route, or send authority.
begin;

create function private.list_registry_model_identity_candidates_for_owner_v1(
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
    where manifest.source_key in ('openrouter.public-models', 'openrouter.public-route-facts')
      and manifest.response_schema_revision in ('openrouter.models.v1', 'openrouter.route-facts.v1')
    order by completion.completed_at desc limit 1;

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

  if v_candidate_count < 1 or v_candidate_count > 2000 or v_identity_count <> v_candidate_count then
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

create function private.review_registry_model_identity_candidates_for_owner_v1(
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
     or p_manifest_id is null or p_candidate_count is null or p_candidate_count not between 1 and 2000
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
      and manifest.source_key in ('openrouter.public-models', 'openrouter.public-route-facts')
      and manifest.response_schema_revision in ('openrouter.models.v1', 'openrouter.route-facts.v1');
  if not found then raise exception 'REGISTRY_IDENTITY_REVIEW_NOT_READY' using errcode = 'P0001'; end if;

  if exists (
    select 1 from (
      select completion.sync_job_id, completion.scan_fence, completion.completed_at
      from public.registry_scan_completions completion
      cross join lateral unnest(completion.manifest_ids) manifest_id(id)
      join public.registry_source_manifests manifest on manifest.id = manifest_id.id
        and manifest.provider_id = completion.provider_id and manifest.approval_state = 'approved'
        and manifest.credential_role is null
      where manifest.source_key in ('openrouter.public-models', 'openrouter.public-route-facts')
        and manifest.response_schema_revision in ('openrouter.models.v1', 'openrouter.route-facts.v1')
      order by completion.completed_at desc limit 1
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

alter function private.list_registry_model_identity_candidates_for_owner_v1(uuid, uuid) owner to noitra_rpc_owner;
alter function private.review_registry_model_identity_candidates_for_owner_v1(uuid, uuid, uuid, bigint, uuid, integer, text, text) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.list_registry_model_identity_candidates_for_owner_v1(uuid, uuid)
  from public, anon, authenticated, noitra_worker, noitra_registry_scanner, noitra_registry_publisher, noitra_registry_operator;
revoke all on function private.review_registry_model_identity_candidates_for_owner_v1(uuid, uuid, uuid, bigint, uuid, integer, text, text)
  from public, anon, authenticated, noitra_worker, noitra_registry_scanner, noitra_registry_publisher, noitra_registry_operator;
grant execute on function private.list_registry_model_identity_candidates_for_owner_v1(uuid, uuid) to noitra_web, postgres;
grant execute on function private.review_registry_model_identity_candidates_for_owner_v1(uuid, uuid, uuid, bigint, uuid, integer, text, text) to noitra_web, postgres;
reset role;

commit;
