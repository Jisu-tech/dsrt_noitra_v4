-- Let the isolated verifier repeat source-span checks through the same live scope ACLs as the worker.
begin;

grant select on private.context_packs to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_evaluation_context_pack_v1(
  p_workspace_id uuid,
  p_attempt_id uuid,
  p_evaluation_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_source jsonb;
  v_run_id uuid;
  v_lane_id uuid;
  v_stage_generation bigint;
  v_expected_digest text;
  v_scope_digest text;
  v_pack private.context_packs%rowtype;
begin
  if p_workspace_id is null or p_attempt_id is null or p_evaluation_id is null then
    raise exception 'INVALID_EVALUATION_CONTEXT_PACK_REQUEST' using errcode = 'P0001';
  end if;

  v_source := private.read_evaluation_deliverable_sources_v1(p_workspace_id,p_attempt_id,p_evaluation_id);
  v_run_id := (v_source->'evaluationInput'->>'runId')::uuid;
  v_lane_id := (v_source->'evaluationInput'->>'laneId')::uuid;
  v_stage_generation := (v_source->'evaluationInput'->>'stageGeneration')::bigint;
  v_expected_digest := v_source->'planCandidate'->'body'->>'contextPackDigest';
  v_scope_digest := v_source->'evaluationInput'->>'scopeDigest';
  if v_expected_digest is null or v_expected_digest !~ '^[0-9a-f]{64}$'
     or v_scope_digest is null or v_scope_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'EVALUATION_CONTEXT_PACK_PIN_INVALID' using errcode = 'P0001';
  end if;

  select p.* into v_pack from private.context_packs p
   where p.workspace_id = p_workspace_id and p.run_id = v_run_id and p.lane_id = v_lane_id
     and p.stage_generation = v_stage_generation and p.pack_digest = v_expected_digest and p.is_winner
   for share;
  if not found or v_pack.pack_body->>'scopeDigest' is distinct from v_scope_digest
     or v_pack.pack_body->>'assessmentDigest' is distinct from v_source->'planCandidate'->'body'->>'assessmentDigest'
     or v_pack.pack_body->>'intakeDigest' is distinct from v_source->'planCandidate'->'body'->>'intakeDigest' then
    raise exception 'EVALUATION_CONTEXT_PACK_UNAVAILABLE' using errcode = 'P0001';
  end if;

  return jsonb_build_object('schemaVersion',1,'digest',v_pack.pack_digest,'body',v_pack.pack_body);
end
$$;

alter function private.read_evaluation_context_pack_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.read_evaluation_context_pack_v1(uuid,uuid,uuid)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)
  to noitra_verifier;
grant execute on function private.read_evaluation_context_pack_v1(uuid,uuid,uuid)
  to noitra_verifier;
grant execute on function private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)
  to noitra_verifier;
reset role;
commit;
