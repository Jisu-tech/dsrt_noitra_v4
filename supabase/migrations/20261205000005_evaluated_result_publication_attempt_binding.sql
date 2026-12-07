-- Bind verifier completion to the persisted execution attempt identity.
begin;

grant select on private.execution_attempts to noitra_rpc_owner;
set local role noitra_rpc_owner;

create or replace function private.enqueue_evaluated_result_publication_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_evaluation private.evaluation_assessment_records%rowtype;
  v_attempt private.execution_attempts%rowtype;
  v_run public.runs%rowtype;
begin
  if new.state <> 'completed' or old.state = 'completed' then return new; end if;
  select * into v_evaluation from private.evaluation_assessment_records e
   where e.workspace_id=new.workspace_id and e.evaluation_id=new.evaluation_id;
  select * into v_attempt from private.execution_attempts a
   where a.workspace_id=new.workspace_id and a.attempt_id=new.attempt_id;
  if not found or v_evaluation.evaluation_id is null
     or v_attempt.run_id is distinct from v_evaluation.run_id
     or v_attempt.lane_id is distinct from v_evaluation.lane_id
     or v_attempt.stage_generation is distinct from v_evaluation.stage_generation
     or new.candidate_manifest_digest is distinct from v_evaluation.candidate_manifest_digest
     or v_evaluation.overall not in ('all_pass','failed','incomplete') then
    raise exception 'EVALUATED_RESULT_PUBLICATION_SOURCE_INVALID' using errcode = '23514';
  end if;
  select * into v_run from public.runs r where r.workspace_id=new.workspace_id and r.id=v_evaluation.run_id;
  if not found or v_run.kind<>'work' or v_run.manifest->>'profile'<>'live'
     or (select count(*) from public.run_lanes l where l.workspace_id=new.workspace_id
       and l.run_id=v_evaluation.run_id)<>1 then
    return new;
  end if;
  insert into private.evaluated_result_publication_jobs(workspace_id,attempt_id,evaluation_id)
  values(new.workspace_id,new.attempt_id,new.evaluation_id)
  on conflict (workspace_id,attempt_id,evaluation_id) do nothing;
  return new;
end
$$;
alter function private.enqueue_evaluated_result_publication_v1() owner to noitra_rpc_owner;

reset role;
commit;
