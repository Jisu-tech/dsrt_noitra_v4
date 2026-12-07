-- Project the latest source-bound deliverable disposition per lane to authorized run readers.
begin;
set local role noitra_rpc_owner;

create or replace function private.get_run(p_actor uuid, p_workspace uuid, p_run uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if not exists (
    select 1 from public.memberships m
    join public.workspaces w on w.id=m.workspace_id and w.state='active'
    where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active'
  ) then
    raise exception 'NOT_FOUND' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'schemaVersion',1,
    'runId',r.id,
    'status',r.status,
    'statusVersion',r.status_version::text,
    'createdAt',r.created_at,
    'input',private.project_input_snapshot_v1(i.payload),
    'eventCursor',coalesce((select max(e.seq)::text from public.run_events e
      where e.workspace_id=r.workspace_id and e.run_id=r.id),'0'),
    'events',coalesce((select jsonb_agg(jsonb_build_object(
        'seq',e.seq::text,'kind',e.kind,'occurredAt',e.created_at,
        'payload',case when e.payload ? 'seq' then jsonb_set(e.payload,'{seq}',to_jsonb(e.seq::text),true)
          else e.payload end) order by e.seq)
      from (select e.seq,e.kind,e.created_at,e.payload from public.run_events e
        where e.workspace_id=r.workspace_id and e.run_id=r.id order by e.seq desc limit 25) e),'[]'::jsonb),
    'lanes',coalesce((select jsonb_agg(jsonb_build_object(
        'id',l.id,'kind',l.kind,'status',l.status,'result',lr.payload) order by l.kind)
      from public.run_lanes l left join public.lane_results lr
        on lr.workspace_id=l.workspace_id and lr.lane_id=l.id
      where l.workspace_id=r.workspace_id and l.run_id=r.id),'[]'::jsonb),
    'evaluationDispositions',coalesce((select jsonb_agg(jsonb_build_object(
        'laneId',latest.lane_id,
        'manifest',jsonb_build_object('schemaVersion',1,'body',latest.manifest_body,'digest',latest.manifest_digest)
      ) order by latest.lane_id)
      from (select distinct on (d.lane_id) d.lane_id,d.manifest_body,d.manifest_digest
        from private.evaluation_deliverable_disposition_records d
        where d.workspace_id=r.workspace_id and d.run_id=r.id
        order by d.lane_id,d.created_at desc,d.evaluation_id desc) latest),'[]'::jsonb)
  ) into v_result
  from public.runs r
  join public.input_snapshots i on i.workspace_id=r.workspace_id and i.id=r.input_id
  where r.workspace_id=p_workspace and r.id=p_run;
  if v_result is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  return v_result;
end
$$;

revoke all on function private.get_run(uuid,uuid,uuid) from public,anon,authenticated,noitra_worker,noitra_registry_operator;
grant execute on function private.get_run(uuid,uuid,uuid) to noitra_web;
reset role;
commit;
