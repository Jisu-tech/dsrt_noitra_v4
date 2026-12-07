-- Bind task data-class requirements to the exact route decision, immutable route
-- node, and prepared request proof. This persists class evidence; it does not
-- authenticate the classification source or authorize a provider send.

grant select on public.route_decisions, public.route_bindings, public.route_bound_nodes to noitra_rpc_owner;
grant select, insert on private.execution_attempts to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.is_canonical_data_class_set_v1(p_value jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_values text[];
  v_count integer;
  v_distinct integer;
begin
  if p_value is null or jsonb_typeof(p_value) is distinct from 'array'
     or jsonb_array_length(p_value) not between 1 and 64 then
    return false;
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_value) item(value)
    where jsonb_typeof(item.value) is distinct from 'string'
       or (item.value #>> '{}') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  ) then
    return false;
  end if;
  select array_agg(item.value order by item.value collate "C"),
         count(*)::integer, count(distinct item.value)::integer
    into v_values, v_count, v_distinct
    from jsonb_array_elements_text(p_value) item(value);
  return v_values is not null and v_count between 1 and 64
    and v_count = v_distinct and to_jsonb(v_values) = p_value;
end
$$;
-- Set routine ACLs while the migration runner still owns each function.
revoke all on function private.is_canonical_data_class_set_v1(jsonb)
  from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.is_canonical_data_class_set_v1(jsonb) owner to noitra_rpc_owner;

create function private.guard_route_binding_data_class_evidence_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_decision public.route_decisions%rowtype;
begin
  select d.* into v_decision
    from public.route_decisions d
   where d.workspace_id = new.workspace_id and d.route_decision_id = new.route_decision_id
     and d.run_id = new.run_id and d.lane_id = new.lane_id
     and d.stage_generation = new.stage_generation
   for share;
  if not found or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind <> 'search' then
    raise exception 'DATA_CLASS_ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if coalesce(new.binding_body->>'dataPolicyDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(new.binding_body->>'dataClassificationDigest','') !~ '^[0-9a-f]{64}$'
     or not private.is_canonical_data_class_set_v1(new.binding_body->'requiredDataClasses')
     or new.binding_body->>'dataPolicyDigest' is distinct from v_decision.decision_input->>'dataPolicyDigest'
     or new.binding_body->>'dataClassificationDigest' is distinct from v_decision.decision_input->>'dataClassificationDigest'
     or new.binding_body->'requiredDataClasses' is distinct from v_decision.decision_input->'requiredDataClasses' then
    raise exception 'DATA_CLASS_ROUTE_SNAPSHOT_MISMATCH' using errcode = '23514';
  end if;

  if jsonb_typeof(new.binding_body->'nodes') is distinct from 'array'
     or jsonb_typeof(v_decision.decision_input->'routes') is distinct from 'array' then
    raise exception 'DATA_CLASS_ROUTE_NODE_SET_INVALID' using errcode = '23514';
  end if;
  if exists (
       select 1
         from jsonb_array_elements(new.binding_body->'nodes') bound(value)
         left join lateral (
           select option.value from jsonb_array_elements(v_decision.decision_input->'routes') option(value)
            where option.value->>'optionId' = bound.value->>'routeOptionId'
         ) selected on true
         left join lateral (
           select receipt.value from jsonb_array_elements(
             case when jsonb_typeof(v_decision.decision_input->'classificationReceipts') = 'array'
               then v_decision.decision_input->'classificationReceipts' else '[]'::jsonb end
           ) receipt(value)
            where receipt.value->>'nodeId' = bound.value->>'nodeId'
         ) classified on true
        where selected.value is null
           or bound.value->>'dataPolicyDigest' is distinct from new.binding_body->>'dataPolicyDigest'
           or bound.value->'dataPolicyDigest' is distinct from selected.value->'dataPolicyDigest'
           or bound.value->'allowedDataClasses' is distinct from selected.value->'allowedDataClasses'
           or not private.is_canonical_data_class_set_v1(bound.value->'allowedDataClasses')
           or exists (
             select 1 from jsonb_array_elements_text(
               case when jsonb_typeof(bound.value->'requiredDataClasses') = 'array'
                 then bound.value->'requiredDataClasses' else '[]'::jsonb end
             ) required(value)
              where not (bound.value->'allowedDataClasses' ? required.value)
           )
           or (selected.value->>'executionKind' = 'model' and classified.value is null)
           or (classified.value is not null and (
             bound.value->>'dataClassificationDigest' is distinct from classified.value#>>'{receipt,dataClassificationDigest}'
             or bound.value->'requiredDataClasses' is distinct from classified.value#>'{receipt,requiredDataClasses}'
             or classified.value#>>'{receipt,schemaVersion}' is distinct from '1'
             or classified.value#>>'{receipt,taxonomyRevision}' is distinct from 'noitra-data-taxonomy-v1'
             or classified.value#>>'{receipt,classifierRevision}' is distinct from 'noitra-provider-text-rules-v1'
             or not private.is_canonical_data_class_set_v1(classified.value#>'{receipt,requiredDataClasses}')
           ))
     ) then
    raise exception 'DATA_CLASS_ROUTE_NODE_MISMATCH' using errcode = '23514';
  end if;
  return new;
end
$$;
revoke all on function private.guard_route_binding_data_class_evidence_v1()
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.guard_route_binding_data_class_evidence_v1() to postgres;
alter function private.guard_route_binding_data_class_evidence_v1() owner to noitra_rpc_owner;
reset role;
create trigger route_binding_data_class_evidence_guard
  before insert on public.route_bindings
  for each row execute function private.guard_route_binding_data_class_evidence_v1();

create function private.guard_execution_attempt_data_class_evidence_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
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
     and b.stage_generation = new.stage_generation
   for share of b, n;
  if not found or v_binding_digest is distinct from new.route_binding_digest then
    raise exception 'DATA_CLASS_ATTEMPT_ROUTE_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if coalesce(new.request_proof_body->>'dataPolicyDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(new.request_proof_body->>'dataClassificationDigest','') !~ '^[0-9a-f]{64}$'
     or not private.is_canonical_data_class_set_v1(new.request_proof_body->'requiredDataClasses')
     then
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
alter function private.guard_execution_attempt_data_class_evidence_v1() owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
create trigger execution_attempt_data_class_evidence_guard
  before insert on private.execution_attempts
  for each row execute function private.guard_execution_attempt_data_class_evidence_v1();

reset role;
