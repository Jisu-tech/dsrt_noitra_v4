-- Extend the local-operation artifact authority to the exact deterministic text concatenator.
-- Existing operation authority and all artifact/schema/lease checks remain mandatory.
begin;
set local role noitra_rpc_owner;

create function private.valid_local_operation_v1(p_operation jsonb)
returns boolean language sql immutable parallel safe set search_path = '' as $$
  select coalesce(p_operation = jsonb_build_object(
      'id','json.object_merge.v1','revision','1.0.0','conflictPolicy','reject_different_values',
      'inputMediaType','application/json','outputMediaType','application/json')
    or p_operation = jsonb_build_object(
      'id','text.concat.v1','revision','1.0.0','ordering','declared_edge_order','separator',E'\n\n',
      'inputMediaType','text/plain','outputMediaType','text/plain'), false)
$$;

alter function private.valid_local_operation_v1(jsonb) owner to noitra_rpc_owner;
revoke all on function private.valid_local_operation_v1(jsonb)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;

create or replace function private.guard_local_execution_node_authority_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_source jsonb;
  v_job_kind text;
  v_expected integer;
  v_actual integer;
begin
  if tg_table_name='execution_node_artifacts' then
    if new.execution_job_id is null then
      raise exception 'EXECUTION_NODE_ARTIFACT_SCOPE_INVALID' using errcode = '23514';
    end if;
    select j.execution_kind into v_job_kind from private.execution_node_jobs j
     where j.workspace_id=new.workspace_id and j.execution_job_id=new.execution_job_id;
    if not found or v_job_kind <> 'local' then return new; end if;
    v_source := private.read_execution_node_local_operation_v1(new.worker_id,new.workspace_id,
      new.execution_job_id,new.lease_fence);
    if not private.valid_local_operation_v1(v_source->'operation')
       or new.plan_digest is distinct from v_source->>'planDigest' then
      raise exception 'EXECUTION_LOCAL_OPERATION_ARTIFACT_AUTHORITY_INVALID' using errcode = '23514';
    end if;
    v_expected := jsonb_array_length(v_source->'outputs');
    select count(*)::integer into v_actual
      from jsonb_array_elements(new.artifact_manifest->'body'->'outputs') o(value)
     where exists(select 1 from jsonb_array_elements(v_source->'outputs') s(value)
       where s.value->>'port'=o.value->>'port' and s.value->>'schemaRef'=o.value->>'schemaRef'
         and s.value->>'schemaDigest'=o.value->'schemaValidation'->>'schemaDigest'
         and s.value->>'schemaBody'->>'x-noitra-output-media-type'=o.value->>'declaredMediaType'
         and o.value->'schemaValidation'->>'validatorRevision'='noitra-ajv-draft07-8.20.0-v1'
         and o.value->'schemaValidation'->>'validatedContentSha256'=o.value->>'contentSha256');
    if v_expected is distinct from v_actual or v_actual <> jsonb_array_length(new.artifact_manifest->'body'->'outputs') then
      raise exception 'EXECUTION_LOCAL_OUTPUT_SCHEMA_RECEIPT_INVALID' using errcode = '23514';
    end if;
    return new;
  end if;

  if old.execution_kind='local' and old.state='leased' and new.state='succeeded' then
    v_source := private.read_execution_node_local_operation_v1(old.lease_owner,old.workspace_id,
      old.execution_job_id,old.fence);
    if not exists(select 1 from private.execution_node_artifacts a
       where a.workspace_id=old.workspace_id and a.execution_job_id=old.execution_job_id
         and a.route_binding_id=old.route_binding_id and a.run_id=old.run_id and a.lane_id=old.lane_id
         and a.stage_generation=old.stage_generation and a.node_id=old.node_id
         and a.worker_id=old.lease_owner and a.lease_fence=old.fence
         and a.plan_digest=v_source->>'planDigest') then
      raise exception 'EXECUTION_LOCAL_ARTIFACT_NOT_READY' using errcode = '23514';
    end if;
  end if;
  return new;
end
$$;

alter function private.guard_local_execution_node_authority_v1() owner to noitra_rpc_owner;
revoke all on function private.guard_local_execution_node_authority_v1()
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;

reset role;
commit;
