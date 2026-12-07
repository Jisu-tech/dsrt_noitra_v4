-- Route bindings and bound nodes are immutable after publication. The attempt
-- insert guard relies on their foreign keys to establish the referenced rows;
-- it does not need SELECT FOR SHARE (which requires UPDATE privileges on those
-- tables and caused valid noitra_rpc_owner inserts to fail closed).
begin;
set local role noitra_rpc_owner;

create or replace function private.guard_execution_attempt_data_class_evidence_v1()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_binding_body jsonb;
  v_binding_digest text;
  v_bound_node jsonb;
begin
  select b.binding_body, b.binding_digest, n.bound_node
    into v_binding_body, v_binding_digest, v_bound_node
    from public.route_bindings b
    join public.route_bound_nodes n on n.workspace_id = b.workspace_id
      and n.route_binding_id = b.route_binding_id and n.run_id = b.run_id
      and n.lane_id = b.lane_id and n.stage_generation = b.stage_generation
      and n.node_id = new.node_id
   where b.workspace_id = new.workspace_id and b.route_binding_id = new.route_binding_id
     and b.run_id = new.run_id and b.lane_id = new.lane_id
     and b.stage_generation = new.stage_generation;
  if not found or v_binding_digest is distinct from new.route_binding_digest then
    raise exception 'DATA_CLASS_ATTEMPT_ROUTE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if coalesce(new.request_proof_body->>'dataPolicyDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(new.request_proof_body->>'dataClassificationDigest','') !~ '^[0-9a-f]{64}$'
     or not private.is_canonical_data_class_set_v1(new.request_proof_body->'requiredDataClasses') then
    raise exception 'DATA_CLASS_ATTEMPT_PROOF_INVALID' using errcode = '23514';
  end if;
  if new.request_proof_body->>'dataPolicyDigest' is distinct from v_binding_body->>'dataPolicyDigest'
     or new.request_proof_body->>'dataPolicyDigest' is distinct from v_bound_node->>'dataPolicyDigest'
     or new.request_proof_body->>'dataClassificationDigest' is distinct from v_bound_node->>'dataClassificationDigest'
     or new.request_proof_body->'requiredDataClasses' is distinct from v_bound_node->'requiredDataClasses'
     or not private.is_canonical_data_class_set_v1(v_bound_node->'allowedDataClasses') then
    raise exception 'DATA_CLASS_ATTEMPT_NODE_MISMATCH' using errcode = '23514';
  end if;
  if exists (
       select 1 from jsonb_array_elements_text(new.request_proof_body->'requiredDataClasses') required(value)
        where not (v_bound_node->'allowedDataClasses' ? required.value)
     ) then
    raise exception 'DATA_CLASS_ATTEMPT_PROOF_MISMATCH' using errcode = '23514';
  end if;
  return new;
end
$$;

revoke all on function private.guard_execution_attempt_data_class_evidence_v1()
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.guard_execution_attempt_data_class_evidence_v1() to postgres;
reset role;
commit;
