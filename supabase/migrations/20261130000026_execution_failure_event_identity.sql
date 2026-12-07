-- Correlate each execution failure with its DAG node for truthful concurrent
-- progress timelines. Historical ExecutionFailed payloads stay unchanged.
-- The exact-source guards fail closed if the deployed RPC body has drifted.
begin;
set local role noitra_rpc_owner;
do $migration$
declare
  v_function regprocedure;
  v_definition text;
  v_old text;
  v_new text;
  v_updated text;
  v_cases record;
begin
  for v_cases in
    select * from (values
      ('private.finish_execution_node_outcome(uuid,uuid,uuid,bigint,text,text)'::regprocedure,
        $old$'seq',v_seq,'laneId',v_job.lane_id,$old$,
        $new$'seq',v_seq,'laneId',v_job.lane_id,'executionJobId',v_job.execution_job_id,$new$),
      ('private.recover_expired_execution_node_job(integer)'::regprocedure,
        $old$'seq',v_seq,'laneId',v_expired.lane_id,$old$,
        $new$'seq',v_seq,'laneId',v_expired.lane_id,'executionJobId',v_expired.execution_job_id,$new$),
      ('private.recover_expired_execution_node_route_jobs_v1(integer)'::regprocedure,
        $old$'seq',v_seq,'laneId',v_terminal.lane_id,$old$,
        $new$'seq',v_seq,'laneId',v_terminal.lane_id,'executionJobId',v_terminal.execution_job_id,$new$)
    ) as patches(function_id,old_fragment,new_fragment)
  loop
    v_function := v_cases.function_id;
    v_old := v_cases.old_fragment;
    v_new := v_cases.new_fragment;
    select pg_catalog.pg_get_functiondef(v_function) into v_definition;
    if v_definition is null
      or length(v_definition)-length(replace(v_definition,v_old,'')) <> length(v_old) then
      raise exception 'EXECUTION_FAILURE_EVENT_PATCH_ANCHOR_MISMATCH'
        using errcode='P0001', detail=v_function::text;
    end if;
    v_updated := replace(v_definition,v_old,v_new);
    execute v_updated;
  end loop;
end
$migration$;
commit;
