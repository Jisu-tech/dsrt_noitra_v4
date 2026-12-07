-- Worker-only current-authorization read for a text fragment in the winning context pack.
set local role noitra_rpc_owner;

create function private.read_context_fragment(
  p_worker uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_lane_id uuid,
  p_pack_digest text,
  p_objective_id text,
  p_fragment_id text,
  p_purpose text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_pack private.context_packs%rowtype;
  v_scope private.context_scopes%rowtype;
  v_fragment private.context_pack_fragments%rowtype;
  v_chunk private.context_chunks%rowtype;
  v_membership public.memberships%rowtype;
  v_policy_status text;
  v_grant_id uuid;
  v_grant_epoch bigint;
  v_checked_at timestamptz;
begin
  if p_worker is null or p_workspace_id is null or p_run_id is null or p_lane_id is null
     or p_pack_digest is null or p_pack_digest !~ '^[0-9a-f]{64}$'
     or p_objective_id is null or length(p_objective_id) not between 1 and 128
     or p_fragment_id is null or length(p_fragment_id) not between 1 and 128
     or p_purpose is null or p_purpose not in ('planning', 'execution', 'verification', 'citation') then
    raise exception 'INVALID_CONTEXT_READ' using errcode = 'P0001';
  end if;

  select p.* into v_pack
    from private.context_packs p
    join public.runs r on r.workspace_id = p.workspace_id and r.id = p.run_id
   where p.workspace_id = p_workspace_id and p.run_id = p_run_id and p.lane_id = p_lane_id
     and p.pack_digest = p_pack_digest and p.is_winner
     and r.status in ('queued', 'running')
   for share of p, r;
  if not found then return jsonb_build_object('ok', false, 'reason', 'NOT_FOUND'); end if;

  select * into v_scope from private.context_scopes s
   where s.workspace_id = p_workspace_id and s.scope_id = v_pack.scope_id
     and s.run_id = p_run_id and s.lane_id = p_lane_id
     and s.stage_generation = v_pack.stage_generation;
  if not found or exists (select 1 from private.context_scope_revocations rev
      where rev.workspace_id = p_workspace_id and rev.scope_id = v_scope.scope_id) then
    return jsonb_build_object('ok', false, 'reason', 'ACCESS_REVOKED');
  end if;

  select m.* into v_membership
    from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
   where m.workspace_id = p_workspace_id and m.user_id = v_scope.principal_id and m.state = 'active'
   for share of m, w;
  if not found or v_membership.epoch <> v_scope.membership_epoch then
    return jsonb_build_object('ok', false, 'reason', 'ACCESS_REVOKED');
  end if;

  select s.status into v_policy_status
    from public.assessment_policy_live_status s
    join public.policy_revisions p on p.id = s.policy_revision_id and p.state = 'approved'
   where s.policy_revision_id = v_scope.policy_revision_id
   for share of s;
  if not found or v_policy_status <> 'active' then
    return jsonb_build_object('ok', false, 'reason', 'ACCESS_REVOKED');
  end if;

  select f.* into v_fragment
    from private.context_pack_fragments f
    join private.context_pack_fragment_objectives fo on fo.workspace_id = f.workspace_id
      and fo.pack_id = f.pack_id and fo.fragment_id = f.fragment_id
      and fo.source_version_id = f.source_version_id and fo.objective_id = p_objective_id
    join private.context_pack_objectives po on po.workspace_id = fo.workspace_id
      and po.pack_id = fo.pack_id and po.objective_id = fo.objective_id
      and po.objective_state = 'continued'
   where f.workspace_id = p_workspace_id and f.pack_id = v_pack.pack_id
     and f.fragment_id = p_fragment_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'NOT_FOUND'); end if;
  if v_fragment.locator_kind <> 'text' then
    return jsonb_build_object('ok', false, 'reason', 'PAYLOAD_UNAVAILABLE');
  end if;

  select sp.grant_id, g.grant_epoch into v_grant_id, v_grant_epoch
    from private.context_scope_members sm
    join private.context_scope_member_objectives so on so.workspace_id = sm.workspace_id
      and so.scope_id = sm.scope_id and so.source_version_id = sm.source_version_id
      and so.objective_id = p_objective_id
    join private.context_scope_member_purposes sp on sp.workspace_id = sm.workspace_id
      and sp.scope_id = sm.scope_id and sp.scope_ordinal = sm.scope_ordinal
      and sp.source_version_id = sm.source_version_id and sp.purpose = p_purpose
    join private.context_source_grants g on g.workspace_id = sp.workspace_id
      and g.source_version_id = sp.source_version_id and g.principal_id = v_scope.principal_id
      and g.grant_id = sp.grant_id and g.grant_epoch = sp.grant_epoch
   where sm.workspace_id = p_workspace_id and sm.scope_id = v_scope.scope_id
     and sm.source_version_id = v_fragment.source_version_id
     and g.active and p_purpose = any(g.allowed_purposes)
     and (g.expires_at is null or g.expires_at > statement_timestamp())
   for share of g;
  if not found or not private.context_source_accessible(
      p_workspace_id, v_scope.scope_id, v_fragment.source_version_id, p_objective_id, p_purpose) then
    return jsonb_build_object('ok', false, 'reason', 'ACCESS_REVOKED');
  end if;

  select c.* into v_chunk from private.context_chunks c
   where c.workspace_id = p_workspace_id and c.chunk_id = v_fragment.chunk_id
     and c.source_version_id = v_fragment.source_version_id
     and c.representation_id = v_fragment.representation_id
     and c.excerpt_digest = v_fragment.payload_digest
     and c.start_byte = v_fragment.start_byte and c.end_byte = v_fragment.end_byte;
  if not found or v_fragment.locator->>'locationRef' is distinct from v_chunk.chunk_id::text
     or v_fragment.locator->>'sourceLocationRef' is distinct from v_chunk.locator->>'sourceLocationRef' then
    return jsonb_build_object('ok', false, 'reason', 'PAYLOAD_UNAVAILABLE');
  end if;

  v_checked_at := clock_timestamp();
  return jsonb_build_object(
    'ok', true,
    'fragment', jsonb_build_object(
      'kind', 'text',
      'fragmentId', v_fragment.fragment_id,
      'sourceVersionId', v_fragment.source_version_id,
      'representationId', v_fragment.representation_id,
      'locator', v_fragment.locator,
      'payloadDigest', v_fragment.payload_digest,
      'byteLength', v_fragment.byte_length,
      'text', v_chunk.excerpt,
      'receipt', jsonb_build_object(
        'schemaVersion', 1,
        'workspaceId', p_workspace_id,
        'principalId', v_scope.principal_id,
        'runId', p_run_id,
        'laneId', p_lane_id,
        'scopeDigest', v_scope.scope_digest,
        'purpose', p_purpose,
        'membershipEpoch', v_scope.membership_epoch,
        'sourceVersionId', v_fragment.source_version_id,
        'sourceAccessEpoch', (select sm.source_access_epoch from private.context_scope_members sm
          where sm.workspace_id = p_workspace_id and sm.scope_id = v_scope.scope_id
            and sm.source_version_id = v_fragment.source_version_id),
        'grantId', v_grant_id,
        'grantEpoch', v_grant_epoch,
        'checkedAtUtc', to_char(v_checked_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      )
    )
  );
end
$$;

revoke all on function private.read_context_fragment(uuid, uuid, uuid, uuid, text, text, text, text)
  from public, anon, authenticated, noitra_web;
revoke all on function private.context_source_accessible(uuid, uuid, uuid, text, text)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.context_source_accessible(uuid, uuid, uuid, text, text)
  to noitra_rpc_owner;
alter function private.read_context_fragment(uuid, uuid, uuid, uuid, text, text, text, text)
  owner to noitra_rpc_owner;
grant execute on function private.read_context_fragment(uuid, uuid, uuid, uuid, text, text, text, text)
  to noitra_worker;

reset role;
