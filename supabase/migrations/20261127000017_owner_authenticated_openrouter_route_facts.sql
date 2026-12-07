-- Give workspace owners a bounded, read-only view of captured OpenRouter route
-- facts. These are provider source claims only and never create route authority.
begin;

create function private.list_registry_openrouter_route_facts_for_owner_v1(
  p_actor_id uuid, p_workspace_id uuid
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_scan record;
  v_count integer;
  v_digest text;
  v_entries jsonb;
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
    raise exception 'REGISTRY_REVIEW_FORBIDDEN' using errcode = 'P0001';
  end if;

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

  if v_count = 0 then
    return jsonb_build_object('schemaVersion', 1, 'workspaceId', p_workspace_id,
      'status', 'unavailable', 'scan', null, 'entries', '[]'::jsonb,
      'routeAuthorityGranted', false);
  end if;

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
      'candidateCount', v_count, 'candidateSetDigest', v_digest
    ), 'entries', v_entries, 'routeAuthorityGranted', false);
end
$$;

alter function private.list_registry_openrouter_route_facts_for_owner_v1(uuid, uuid) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.list_registry_openrouter_route_facts_for_owner_v1(uuid, uuid)
  from public, anon, authenticated, noitra_worker, noitra_registry_scanner,
       noitra_registry_publisher, noitra_registry_operator;
grant execute on function private.list_registry_openrouter_route_facts_for_owner_v1(uuid, uuid)
  to noitra_web, postgres;
reset role;

commit;
