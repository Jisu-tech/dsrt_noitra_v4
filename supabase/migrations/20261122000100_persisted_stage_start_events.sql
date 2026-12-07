-- Record real orchestration stage starts in the append-only run ledger when a
-- durable worker lease is granted. These events describe system stages only.

create function private.record_run_stage_start()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_kind text;
  v_seq bigint;
begin
  if new.state is distinct from 'leased'
     or old.state = 'leased' and old.fence = new.fence then
    return new;
  end if;

  if tg_table_schema = 'public' and tg_table_name = 'assessment_orchestration_jobs' then
    if new.job_kind = 'assessment' then
      v_event_kind := 'AssessmentStarted';
    elsif new.job_kind = 'context' then
      v_event_kind := 'ContextPackStarted';
    else
      return new;
    end if;
  elsif tg_table_schema = 'private' and tg_table_name = 'planning_jobs' then
    v_event_kind := 'PlanStarted';
  else
    raise exception 'STAGE_START_TRIGGER_SOURCE_INVALID' using errcode = 'P0001';
  end if;

  if new.workspace_id is null or new.run_id is null or new.lane_id is null
     or new.stage_generation not between 1 and 2147483647 then
    raise exception 'STAGE_START_IDENTITY_INVALID' using errcode = 'P0001';
  end if;

  perform 1 from public.runs r
   where r.workspace_id = new.workspace_id and r.id = new.run_id
   for update;
  if not found then
    raise exception 'RUN_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select coalesce(max(e.seq), 0) + 1 into v_seq
    from public.run_events e
   where e.workspace_id = new.workspace_id and e.run_id = new.run_id;

  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (new.workspace_id, new.run_id, v_seq, v_event_kind, jsonb_build_object(
    'schemaVersion', 1,
    'runId', new.run_id,
    'seq', v_seq::text,
    'laneId', new.lane_id,
    'stageGeneration', new.stage_generation::integer,
    'reasonCategory', null
  ));
  return new;
end
$$;

create trigger assessment_stage_start_event
  after update of state, fence on public.assessment_orchestration_jobs
  for each row execute function private.record_run_stage_start();
create trigger planning_stage_start_event
  after update of state, fence on private.planning_jobs
  for each row execute function private.record_run_stage_start();
revoke all on function private.record_run_stage_start() from public, anon, authenticated, noitra_web, noitra_worker;
alter function private.record_run_stage_start() owner to noitra_rpc_owner;
