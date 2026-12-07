-- Record a workspace owner's review of one exact, complete OpenRouter source
-- fact capture. This is an evidence review only; it grants no route authority.
begin;

create table public.registry_openrouter_route_fact_reviews (
  id uuid primary key default gen_random_uuid(),
  sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
  scan_fence bigint not null check (scan_fence > 0),
  source_manifest_id uuid not null references public.registry_source_manifests(id) on delete restrict,
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  reviewer_id uuid not null references auth.users(id) on delete restrict,
  candidate_count integer not null check (candidate_count between 1 and 2000),
  candidate_set_digest text not null check (candidate_set_digest ~ '^[0-9a-f]{64}$'),
  review_evidence_digest text not null check (review_evidence_digest ~ '^[0-9a-f]{64}$'),
  decision_digest text not null check (decision_digest ~ '^[0-9a-f]{64}$'),
  reviewed_at timestamptz not null default clock_timestamp(),
  unique (sync_job_id, scan_fence, source_manifest_id, workspace_id)
);

create trigger registry_openrouter_route_fact_reviews_append_only
  before update or delete on public.registry_openrouter_route_fact_reviews
  for each row execute function private.reject_append_only_change();
alter table public.registry_openrouter_route_fact_reviews enable row level security;
create policy registry_openrouter_route_fact_reviews_rpc_owner
  on public.registry_openrouter_route_fact_reviews for all to noitra_rpc_owner
  using (true) with check (true);
revoke all on public.registry_openrouter_route_fact_reviews
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner,
       noitra_registry_publisher, noitra_registry_operator;
grant select, insert on public.registry_openrouter_route_fact_reviews to noitra_rpc_owner;

create function private.get_registry_openrouter_route_facts_for_owner_review_v1(
  p_actor_id uuid, p_workspace_id uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_scan record;
  v_count integer;
  v_digest text;
  v_entries jsonb;
  v_review public.registry_openrouter_route_fact_reviews%rowtype;
begin
  if p_actor_id is null or p_workspace_id is null then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships membership
    join public.workspaces workspace on workspace.id = membership.workspace_id
    where membership.workspace_id = p_workspace_id and membership.user_id = p_actor_id
      and membership.role = 'owner' and membership.state = 'active' and workspace.state = 'active'
  ) then raise exception 'REGISTRY_REVIEW_FORBIDDEN' using errcode = 'P0001'; end if;

  select completion.sync_job_id, completion.scan_fence, completion.provider_id,
      completion.source_scope_digest, completion.source_digest, completion.completed_at,
      manifest.id as manifest_id, manifest.source_key, manifest.response_schema_revision,
      observation.id as observation_id, observation.captured_payload_digest,
      observation.verified_uri, observation.fetched_at
    into v_scan
    from public.registry_scan_completions completion
    cross join lateral unnest(completion.manifest_ids) manifest_id(id)
    join public.registry_source_manifests manifest on manifest.id = manifest_id.id
      and manifest.provider_id = completion.provider_id and manifest.approval_state = 'approved'
      and manifest.credential_role is null and manifest.source_key = 'openrouter.public-route-facts'
      and manifest.response_schema_revision = 'openrouter.route-facts.v1'
    join public.registry_observations observation on observation.source_manifest_id = manifest.id
      and observation.provider_id = completion.provider_id
      and observation.scope_digest = completion.source_scope_digest
      and observation.coverage_status = 'complete'
    where exists (
      select 1 from public.registry_staging_pages page
      where page.sync_job_id = completion.sync_job_id and page.fence = completion.scan_fence
        and page.source_manifest_id = manifest.id and page.observation_id = observation.id
        and page.response_digest = observation.captured_payload_digest
    )
    order by completion.completed_at desc limit 1;

  if not found then
    return jsonb_build_object('schemaVersion', 1, 'workspaceId', p_workspace_id,
      'status', 'unavailable', 'scan', null, 'entries', '[]'::jsonb,
      'routeAuthorityGranted', false);
  end if;

  select count(*)::integer,
      encode(extensions.digest(convert_to(coalesce(string_agg(candidate.candidate_digest, E'\n'
        order by candidate.model_id), ''), 'UTF8'), 'sha256'), 'hex'),
      coalesce(jsonb_agg(jsonb_build_object(
        'modelId', candidate.model_id,
        'displayName', candidate.candidate->>'displayName',
        'candidateDigest', candidate.candidate_digest,
        'facts', candidate.candidate->'facts',
        'evidence', candidate.candidate->'evidence'
      ) order by candidate.model_id), '[]'::jsonb)
    into v_count, v_digest, v_entries
    from public.registry_openrouter_route_fact_candidates candidate
    where candidate.sync_job_id = v_scan.sync_job_id and candidate.scan_fence = v_scan.scan_fence
      and candidate.provider_id = v_scan.provider_id and candidate.source_manifest_id = v_scan.manifest_id;
  if v_count = 0 or v_count > 2000 then
    raise exception 'REGISTRY_ROUTE_FACT_SET_INVALID' using errcode = 'P0001';
  end if;

  select * into v_review from public.registry_openrouter_route_fact_reviews review
    where review.sync_job_id = v_scan.sync_job_id and review.scan_fence = v_scan.scan_fence
      and review.source_manifest_id = v_scan.manifest_id and review.workspace_id = p_workspace_id;
  return jsonb_build_object('schemaVersion', 1, 'workspaceId', p_workspace_id,
    'status', 'available', 'scan', jsonb_build_object(
      'syncJobId', v_scan.sync_job_id, 'scanFence', v_scan.scan_fence::text,
      'manifestId', v_scan.manifest_id, 'sourceKey', v_scan.source_key,
      'parserRevision', v_scan.response_schema_revision,
      'sourceDigest', v_scan.source_digest,
      'capturedResponseDigest', v_scan.captured_payload_digest,
      'verifiedUri', v_scan.verified_uri,
      'fetchedAtUtc', v_scan.fetched_at,
      'completedAtUtc', v_scan.completed_at,
      'candidateCount', v_count, 'candidateSetDigest', v_digest,
      'reviewStatus', case when found then 'reviewed' else 'pending' end,
      'reviewedAtUtc', case when found then v_review.reviewed_at else null end
    ), 'entries', v_entries, 'routeAuthorityGranted', false);
end
$$;

create function private.review_openrouter_route_facts_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid, p_job_id uuid, p_fence bigint,
  p_manifest_id uuid, p_candidate_count integer, p_candidate_set_digest text,
  p_confirmation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_scan record;
  v_count integer;
  v_digest text;
  v_review public.registry_openrouter_route_fact_reviews%rowtype;
  v_evidence_digest text;
  v_decision_digest text;
begin
  if p_actor_id is null or p_workspace_id is null or p_job_id is null or p_fence is null or p_fence < 1
     or p_manifest_id is null or p_candidate_count is null or p_candidate_count not between 1 and 2000
     or coalesce(p_candidate_set_digest, '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_confirmation, '') <> 'I_REVIEWED_ALL_OPENROUTER_ROUTE_FACTS' then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships membership
    join public.workspaces workspace on workspace.id = membership.workspace_id
    where membership.workspace_id = p_workspace_id and membership.user_id = p_actor_id
      and membership.role = 'owner' and membership.state = 'active' and workspace.state = 'active'
  ) then raise exception 'REGISTRY_REVIEW_FORBIDDEN' using errcode = 'P0001'; end if;

  select completion.sync_job_id, completion.scan_fence, completion.provider_id,
      completion.source_scope_digest, completion.source_digest, completion.completed_at,
      manifest.id as manifest_id, manifest.source_key, manifest.response_schema_revision
    into v_scan
    from public.registry_scan_completions completion
    cross join lateral unnest(completion.manifest_ids) manifest_id(id)
    join public.registry_source_manifests manifest on manifest.id = manifest_id.id
      and manifest.provider_id = completion.provider_id and manifest.approval_state = 'approved'
      and manifest.credential_role is null and manifest.source_key = 'openrouter.public-route-facts'
      and manifest.response_schema_revision = 'openrouter.route-facts.v1'
    where completion.sync_job_id = p_job_id and completion.scan_fence = p_fence
      and manifest.id = p_manifest_id;
  if not found then raise exception 'REGISTRY_REVIEW_NOT_READY' using errcode = 'P0001'; end if;

  if exists (
    select 1 from (
      select completion.sync_job_id, completion.scan_fence
      from public.registry_scan_completions completion
      cross join lateral unnest(completion.manifest_ids) manifest_id(id)
      join public.registry_source_manifests manifest on manifest.id = manifest_id.id
        and manifest.provider_id = completion.provider_id and manifest.approval_state = 'approved'
        and manifest.credential_role is null and manifest.source_key = 'openrouter.public-route-facts'
        and manifest.response_schema_revision = 'openrouter.route-facts.v1'
      order by completion.completed_at desc limit 1
    ) latest where latest.sync_job_id <> p_job_id or latest.scan_fence <> p_fence
  ) then raise exception 'REGISTRY_REVIEW_STALE' using errcode = 'P0001'; end if;

  select count(*)::integer,
      encode(extensions.digest(convert_to(coalesce(string_agg(candidate.candidate_digest, E'\n'
        order by candidate.model_id), ''), 'UTF8'), 'sha256'), 'hex')
    into v_count, v_digest
    from public.registry_openrouter_route_fact_candidates candidate
    where candidate.sync_job_id = p_job_id and candidate.scan_fence = p_fence
      and candidate.provider_id = v_scan.provider_id and candidate.source_manifest_id = p_manifest_id;
  if v_count <> p_candidate_count or v_digest <> p_candidate_set_digest then
    raise exception 'REGISTRY_REVIEW_CANDIDATE_SET_MISMATCH' using errcode = 'P0001';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    p_workspace_id::text || ':' || p_job_id::text || ':' || p_fence::text || ':' || p_manifest_id::text, 0));
  select * into v_review from public.registry_openrouter_route_fact_reviews review
    where review.sync_job_id = p_job_id and review.scan_fence = p_fence
      and review.source_manifest_id = p_manifest_id and review.workspace_id = p_workspace_id;
  if found then
    return jsonb_build_object('schemaVersion', 1, 'status', 'already_reviewed',
      'syncJobId', p_job_id, 'scanFence', p_fence::text, 'sourceManifestId', p_manifest_id,
      'candidateCount', v_review.candidate_count, 'candidateSetDigest', v_review.candidate_set_digest,
      'decisionDigest', v_review.decision_digest, 'reviewedAtUtc', v_review.reviewed_at,
      'routeAuthorityGranted', false);
  end if;

  v_evidence_digest := encode(extensions.digest(convert_to(jsonb_build_object(
    'schemaVersion', 1, 'reviewType', 'openrouter_route_fact_source_claims_only',
    'workspaceId', p_workspace_id, 'reviewerId', p_actor_id, 'syncJobId', p_job_id,
    'scanFence', p_fence::text, 'sourceManifestId', p_manifest_id,
    'candidateCount', p_candidate_count, 'candidateSetDigest', p_candidate_set_digest,
    'confirmation', 'I_REVIEWED_ALL_OPENROUTER_ROUTE_FACTS',
    'authority', 'source_claim_review_only_no_route_authority'
  )::text, 'UTF8'), 'sha256'), 'hex');
  v_decision_digest := encode(extensions.digest(convert_to(jsonb_build_object(
    'schemaVersion', 1, 'reviewEvidenceDigest', v_evidence_digest,
    'sourceDigest', v_scan.source_digest, 'decision', 'reviewed_source_claims_only'
  )::text, 'UTF8'), 'sha256'), 'hex');
  insert into public.registry_openrouter_route_fact_reviews(
    sync_job_id, scan_fence, source_manifest_id, workspace_id, reviewer_id,
    candidate_count, candidate_set_digest, review_evidence_digest, decision_digest
  ) values (
    p_job_id, p_fence, p_manifest_id, p_workspace_id, p_actor_id,
    p_candidate_count, p_candidate_set_digest, v_evidence_digest, v_decision_digest
  ) returning * into v_review;
  return jsonb_build_object('schemaVersion', 1, 'status', 'reviewed',
    'syncJobId', p_job_id, 'scanFence', p_fence::text, 'sourceManifestId', p_manifest_id,
    'candidateCount', v_review.candidate_count, 'candidateSetDigest', v_review.candidate_set_digest,
    'decisionDigest', v_review.decision_digest, 'reviewedAtUtc', v_review.reviewed_at,
    'routeAuthorityGranted', false);
end
$$;

alter function private.get_registry_openrouter_route_facts_for_owner_review_v1(uuid, uuid) owner to noitra_rpc_owner;
alter function private.review_openrouter_route_facts_for_owner_v1(uuid, uuid, uuid, bigint, uuid, integer, text, text)
  owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.get_registry_openrouter_route_facts_for_owner_review_v1(uuid, uuid)
  from public, anon, authenticated, noitra_worker, noitra_registry_scanner,
       noitra_registry_publisher, noitra_registry_operator;
revoke all on function private.review_openrouter_route_facts_for_owner_v1(uuid, uuid, uuid, bigint, uuid, integer, text, text)
  from public, anon, authenticated, noitra_worker, noitra_registry_scanner,
       noitra_registry_publisher, noitra_registry_operator;
grant execute on function private.get_registry_openrouter_route_facts_for_owner_review_v1(uuid, uuid)
  to noitra_web, postgres;
grant execute on function private.review_openrouter_route_facts_for_owner_v1(uuid, uuid, uuid, bigint, uuid, integer, text, text)
  to noitra_web, postgres;
reset role;

commit;
