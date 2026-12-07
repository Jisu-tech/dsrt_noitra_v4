-- Read the immutable quote-time route authority only under the routing lease.
-- Provider send still requires a separate, current authorization check.

create function private.read_routing_quote_authority(
  p_worker uuid,
  p_workspace_id uuid,
  p_routing_job_id uuid,
  p_fence bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null or p_fence is null or p_fence <= 0 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  select jsonb_build_object(
    'schemaVersion', 1,
    'quoteId', q.id,
    'workspaceId', q.workspace_id,
    'ownerId', q.user_id,
    'mode', q.proposal#>>'{mode,kind}',
    'pins', q.pins
  ) into v_result
    from private.routing_jobs j
    join public.runs r on r.workspace_id = j.workspace_id and r.id = j.run_id
    join public.run_lanes l on l.workspace_id = j.workspace_id and l.run_id = j.run_id and l.id = j.lane_id
    join public.quotes q on q.workspace_id = r.workspace_id and q.id = r.quote_id
      and q.consumed_run_id = r.id
   where j.workspace_id = p_workspace_id and j.routing_job_id = p_routing_job_id
     and j.state = 'leased' and j.lease_owner = p_worker and j.fence = p_fence
     and j.lease_until >= clock_timestamp()
     and r.status in ('queued', 'running') and l.status in ('queued', 'running')
     and jsonb_typeof(q.pins->'routeAuthoritySource') = 'object'
   for share of j, r, l, q;

  if v_result is null then
    raise exception 'ROUTE_QUOTE_AUTHORITY_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if octet_length(convert_to(v_result::text, 'UTF8')) > 1048576 then
    raise exception 'ROUTE_QUOTE_AUTHORITY_TOO_LARGE' using errcode = 'P0001';
  end if;
  return v_result;
end
$$;

revoke all on function private.read_routing_quote_authority(uuid, uuid, uuid, bigint)
  from public, anon, authenticated, noitra_web, noitra_worker;
grant execute on function private.read_routing_quote_authority(uuid, uuid, uuid, bigint)
  to noitra_worker;
alter function private.read_routing_quote_authority(uuid, uuid, uuid, bigint)
  owner to noitra_rpc_owner;
