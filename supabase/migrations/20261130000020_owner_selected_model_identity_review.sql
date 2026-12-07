-- Let a workspace owner verify one exact, source-backed model identity without
-- attesting to the rest of a large provider catalog. This grants no route authority.
begin;

create table public.registry_model_identity_candidate_reviews (
  candidate_id uuid primary key references public.registry_model_inventory_candidates(id) on delete restrict,
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  reviewer_id uuid not null references auth.users(id) on delete restrict,
  sync_job_id uuid not null,
  scan_fence bigint not null check (scan_fence > 0),
  provider_id uuid not null,
  source_manifest_id uuid not null,
  source_scope_digest text not null check (source_scope_digest ~ '^[0-9a-f]{64}$'),
  model_id text not null check (length(model_id) between 1 and 512),
  candidate_digest text not null check (candidate_digest ~ '^[0-9a-f]{64}$'),
  review_evidence_digest text not null check (review_evidence_digest ~ '^[0-9a-f]{64}$'),
  decision_digest text not null check (decision_digest ~ '^[0-9a-f]{64}$'),
  reviewed_at timestamptz not null default clock_timestamp(),
  foreign key (sync_job_id, scan_fence, provider_id, source_scope_digest)
    references public.registry_scan_completions(sync_job_id, scan_fence, provider_id, source_scope_digest) on delete restrict,
  foreign key (provider_id, source_manifest_id)
    references public.registry_source_manifests(provider_id, id) on delete restrict
);

create trigger registry_model_identity_candidate_reviews_append_only
  before update or delete on public.registry_model_identity_candidate_reviews
  for each row execute function private.reject_append_only_change();
alter table public.registry_model_identity_candidate_reviews enable row level security;
alter table public.registry_model_identity_candidate_reviews force row level security;
create policy registry_model_identity_candidate_reviews_rpc_scope
  on public.registry_model_identity_candidate_reviews for all to noitra_rpc_owner
  using (true) with check (true);
revoke all on public.registry_model_identity_candidate_reviews
  from public, anon, authenticated, noitra_web, noitra_worker,
    noitra_registry_scanner, noitra_registry_publisher, noitra_registry_operator;
grant select, insert on public.registry_model_identity_candidate_reviews to noitra_rpc_owner;
grant select, insert on public.provider_model_identities to noitra_rpc_owner;

-- The migration session owns the public schema; the SECURITY DEFINER owner has
-- USAGE only there. Create and secure the table before switching to that role.
set local role noitra_rpc_owner;

create function private.review_registry_model_identity_candidate_for_owner_v1(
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
      completion.source_scope_digest, manifest.id as manifest_id
    into v_scan
    from public.registry_scan_completions completion
    join public.registry_source_manifests manifest
      on manifest.id = any(completion.manifest_ids)
      and manifest.provider_id = completion.provider_id
      and manifest.coverage_scope_digest = completion.source_scope_digest
      and manifest.approval_state = 'approved' and manifest.credential_role is null
    where completion.sync_job_id = p_sync_job_id and completion.scan_fence = p_scan_fence
      and manifest.id = p_source_manifest_id
      and manifest.source_key = 'openrouter.public-models'
      and manifest.response_schema_revision = 'openrouter.models.v1';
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
      where manifest.source_key = 'openrouter.public-models'
        and manifest.response_schema_revision = 'openrouter.models.v1'
      order by completion.completed_at desc, completion.sync_job_id desc limit 1
    ) latest where latest.sync_job_id <> p_sync_job_id or latest.scan_fence <> p_scan_fence
  ) then raise exception 'REGISTRY_IDENTITY_REVIEW_STALE' using errcode = 'P0001'; end if;

  select * into v_candidate from public.registry_model_inventory_candidates candidate
    where candidate.sync_job_id = p_sync_job_id and candidate.scan_fence = p_scan_fence
      and candidate.provider_id = v_scan.provider_id and candidate.source_manifest_id = p_source_manifest_id
      and candidate.model_id = p_model_id and candidate.candidate_digest = p_candidate_digest;
  if not found or v_candidate.source_scope_digest <> v_scan.source_scope_digest
    or v_candidate.parser_revision <> 'openrouter.models.v1'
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

alter function private.review_registry_model_identity_candidate_for_owner_v1(
  uuid, uuid, uuid, bigint, uuid, text, text, text) owner to noitra_rpc_owner;
revoke all on function private.review_registry_model_identity_candidate_for_owner_v1(
  uuid, uuid, uuid, bigint, uuid, text, text, text)
  from public, anon, authenticated, noitra_worker, noitra_registry_operator;
grant execute on function private.review_registry_model_identity_candidate_for_owner_v1(
  uuid, uuid, uuid, bigint, uuid, text, text, text) to noitra_web, postgres;

reset role;
commit;
