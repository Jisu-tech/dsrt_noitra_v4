-- Preserve the V1 artifact and completion RPC contracts while moving edge
-- lineage from one route binding/stage to the immutable plan identity.
begin;

set local role noitra_rpc_owner;

do $$
declare
  v_definition text;
  v_before text;
  v_old text;
  v_new text;
  v_count integer;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.persist_execution_node_artifact_v1(uuid,uuid,uuid,bigint,jsonb,bytea)'::regprocedure
  );
  if encode(extensions.digest(convert_to(v_definition,'UTF8'),'sha256'),'hex')
     <> '9868536967bb9c47bc4035fa087b229216e4b1ea2bcd1f7466ff14efa680003b' then
    raise exception 'EXECUTION_ARTIFACT_PERSIST_ROUTINE_SOURCE_DRIFT' using errcode='55000';
  end if;
  v_before := v_definition;

  v_old := 'parent.route_binding_id=v_job.route_binding_id';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'EXECUTION_ARTIFACT_PERSIST_PARENT_BINDING_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,'parent.plan_execution_id=v_job.plan_execution_id');

  v_old := 'parent.stage_generation=v_job.stage_generation and parent.node_id=i.value->>''producerNodeId''';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'EXECUTION_ARTIFACT_PERSIST_PARENT_STAGE_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,'parent.node_id=i.value->>''producerNodeId''');

  v_old := 'parent_job.execution_job_id=parent.execution_job_id and parent_job.state=''succeeded''';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'EXECUTION_ARTIFACT_PERSIST_PARENT_JOB_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,
    'parent_job.execution_job_id=parent.execution_job_id and parent_job.plan_execution_id=v_job.plan_execution_id and parent_job.state=''succeeded''');

  v_old := 'v_plan_digest := v_decision.decision_input #>> ''{plan,digest}'';';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'EXECUTION_ARTIFACT_PERSIST_PLAN_DIGEST_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,v_old || E'\n  if v_job.plan_execution_id is null or not exists(\n      select 1 from private.execution_plan_instances i\n       where i.workspace_id=v_job.workspace_id and i.plan_execution_id=v_job.plan_execution_id\n         and i.run_id=v_job.run_id and i.lane_id=v_job.lane_id and i.plan_digest=v_plan_digest\n    ) then\n    raise exception ''EXECUTION_PLAN_INSTANCE_MISMATCH'' using errcode=''23514'';\n  end if;');
  if v_definition=v_before then raise exception 'EXECUTION_ARTIFACT_PERSIST_REWRITE_EMPTY' using errcode='55000'; end if;
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef(
    'private.read_execution_node_predecessor_artifacts_v1(uuid,uuid,uuid,bigint)'::regprocedure
  );
  if encode(extensions.digest(convert_to(v_definition,'UTF8'),'sha256'),'hex')
     <> '8665614213fe378a73029094a619f5bdde22206d03d15d4365694823cc465eb9' then
    raise exception 'EXECUTION_ARTIFACT_READ_ROUTINE_SOURCE_DRIFT' using errcode='55000';
  end if;
  v_before := v_definition;

  v_old := 'a.route_binding_id=v_job.route_binding_id';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>4 then raise exception 'EXECUTION_ARTIFACT_READ_BINDING_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,'a.plan_execution_id=v_job.plan_execution_id');

  v_old := 'and a.stage_generation=v_job.stage_generation';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>4 then raise exception 'EXECUTION_ARTIFACT_READ_STAGE_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,'');

  v_old := 'parent.execution_job_id=a.execution_job_id and parent.state=''succeeded''';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>4 then raise exception 'EXECUTION_ARTIFACT_READ_PARENT_JOB_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,
    'parent.execution_job_id=a.execution_job_id and parent.plan_execution_id=v_job.plan_execution_id and parent.state=''succeeded''');

  v_old := 'v_plan:=v_decision.decision_input #> ''{plan,body}'';';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'EXECUTION_ARTIFACT_READ_PLAN_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,v_old || E'\n  if v_job.plan_execution_id is null or not exists(\n      select 1 from private.execution_plan_instances i\n       where i.workspace_id=v_job.workspace_id and i.plan_execution_id=v_job.plan_execution_id\n         and i.run_id=v_job.run_id and i.lane_id=v_job.lane_id\n         and i.plan_digest=v_decision.decision_input #>> ''{plan,digest}''\n    ) then\n    raise exception ''EXECUTION_PLAN_INSTANCE_MISMATCH'' using errcode=''23514'';\n  end if;');
  if v_definition=v_before then raise exception 'EXECUTION_ARTIFACT_READ_REWRITE_EMPTY' using errcode='55000'; end if;
  execute v_definition;

  v_definition := pg_catalog.pg_get_functiondef(
    'private.complete_execution_node_job(uuid,uuid,uuid,bigint)'::regprocedure
  );
  if encode(extensions.digest(convert_to(v_definition,'UTF8'),'sha256'),'hex')
     <> 'b485730185a6d1dc2123c5daeb83e0920389f12fec2f928fe8a473d9e48bc5ef' then
    raise exception 'EXECUTION_NODE_COMPLETE_ROUTINE_SOURCE_DRIFT' using errcode='55000';
  end if;
  v_before := v_definition;

  v_old := 'next_node.workspace_id=p_workspace_id and next_node.route_binding_id=v_job.route_binding_id';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'EXECUTION_NODE_COMPLETE_CHILD_SCOPE_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,
    'next_node.workspace_id=p_workspace_id and next_node.plan_execution_id=v_job.plan_execution_id and next_node.run_id=v_job.run_id and next_node.lane_id=v_job.lane_id');

  v_old := 'parent.workspace_id=next_node.workspace_id and parent.route_binding_id=next_node.route_binding_id';
  v_count := (length(v_definition)-length(replace(v_definition,v_old,'')))/length(v_old);
  if v_count<>1 then raise exception 'EXECUTION_NODE_COMPLETE_PARENT_SCOPE_SHAPE' using errcode='55000'; end if;
  v_definition := replace(v_definition,v_old,
    'parent.workspace_id=next_node.workspace_id and parent.plan_execution_id=next_node.plan_execution_id and parent.run_id=next_node.run_id and parent.lane_id=next_node.lane_id');

  if v_definition=v_before then raise exception 'EXECUTION_NODE_COMPLETE_REWRITE_EMPTY' using errcode='55000'; end if;
  execute v_definition;
end
$$;

reset role;
commit;
