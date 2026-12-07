-- Derive the next model-attempt ordinal from immutable attempt history, not
-- from queue delivery attempts (which may include pre-preparation crashes).
begin;

grant select on public.route_bound_nodes to noitra_rpc_owner;
grant select on private.execution_attempts to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.next_execution_attempt_ordinal(
  p_worker uuid,p_workspace_id uuid,p_execution_job_id uuid,p_fence bigint
)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_job private.execution_node_jobs%rowtype;
  v_attempt_max smallint;
  v_last_ordinal smallint;
  v_last_state text;
  v_next integer;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_fence is null or p_fence < 1 then
    raise exception 'INVALID_EXECUTION_ATTEMPT_ORDINAL_REQUEST' using errcode = 'P0001';
  end if;
  select * into v_job from private.execution_node_jobs j
   where j.workspace_id=p_workspace_id and j.execution_job_id=p_execution_job_id for update;
  if not found or v_job.state <> 'leased' or v_job.execution_kind <> 'model'
     or v_job.lease_owner <> p_worker or v_job.fence <> p_fence
     or v_job.lease_until <= clock_timestamp() then
    raise exception 'EXECUTION_NODE_LEASE_LOST' using errcode = 'P0001';
  end if;
  select n.attempt_max into v_attempt_max from public.route_bound_nodes n
   where n.workspace_id=v_job.workspace_id and n.route_binding_id=v_job.route_binding_id
     and n.run_id=v_job.run_id and n.lane_id=v_job.lane_id
     and n.stage_generation=v_job.stage_generation and n.node_id=v_job.node_id
     and n.execution_kind='model';
  if not found then raise exception 'EXECUTION_ATTEMPT_NODE_UNAVAILABLE' using errcode = 'P0001'; end if;
  select max(a.attempt_ordinal),(array_agg(a.dispatch_state order by a.attempt_ordinal desc))[1]
    into v_last_ordinal,v_last_state from private.execution_attempts a
   where a.workspace_id=v_job.workspace_id and a.route_binding_id=v_job.route_binding_id
     and a.run_id=v_job.run_id and a.lane_id=v_job.lane_id
     and a.stage_generation=v_job.stage_generation and a.node_id=v_job.node_id;
  if v_last_state is not null and v_last_state not in ('known_not_sent','definitive_rejected') then
    raise exception 'EXECUTION_RETRY_NOT_AUTHORIZED' using errcode = '23514';
  end if;
  v_next := coalesce(v_last_ordinal,0)+1;
  if v_next > v_attempt_max or v_next > 5 then
    raise exception 'EXECUTION_ATTEMPT_LIMIT_REACHED' using errcode = '23514';
  end if;
  return v_next;
end
$$;

alter function private.next_execution_attempt_ordinal(uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
revoke all on function private.next_execution_attempt_ordinal(uuid,uuid,uuid,bigint)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.next_execution_attempt_ordinal(uuid,uuid,uuid,bigint) to noitra_worker;
reset role;
commit;
