-- Allow a routing worker to extend only its own unexpired lease at the same fence.
begin;

create function private.renew_routing_job_lease(
  p_worker uuid, p_workspace_id uuid, p_routing_job_id uuid, p_fence bigint, p_lease_seconds integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_job private.routing_jobs%rowtype;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null
     or p_fence is null or p_fence < 1 or p_lease_seconds not between 10 and 300 then
    raise exception 'INVALID_ROUTING_LEASE_RENEWAL' using errcode = 'P0001';
  end if;
  update private.routing_jobs j
     set lease_until = clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds)
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
     and j.state = 'leased' and j.lease_owner = p_worker and j.fence = p_fence
     and j.lease_until > clock_timestamp()
     and exists (
       select 1 from public.runs r
        where r.workspace_id = j.workspace_id and r.id = j.run_id and r.status in ('queued','running')
     )
   returning j.* into v_job;
  if not found then
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;
  return jsonb_build_object('schemaVersion',1,'workspaceId',v_job.workspace_id,
    'routingJobId',v_job.routing_job_id,'leaseFence',v_job.fence::text,'leaseUntilUtc',v_job.lease_until);
end
$$;

alter function private.renew_routing_job_lease(uuid,uuid,uuid,bigint,integer) owner to noitra_rpc_owner;
set local role noitra_rpc_owner;
revoke all on function private.renew_routing_job_lease(uuid,uuid,uuid,bigint,integer)
  from public, anon, authenticated, noitra_web, noitra_registry_operator;
grant select, update on private.routing_jobs to noitra_rpc_owner;
grant select on public.runs to noitra_rpc_owner;
grant execute on function private.renew_routing_job_lease(uuid,uuid,uuid,bigint,integer) to noitra_worker;

commit;
