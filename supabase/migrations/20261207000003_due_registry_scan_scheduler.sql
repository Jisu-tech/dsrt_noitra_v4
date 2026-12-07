begin;
set local role noitra_rpc_owner;

-- Queue one scan in the current six-hour UTC slot for every approved public
-- provider/source scope. The unique job key makes repeated worker polls safe.
create function private.enqueue_due_registry_sync_jobs_v1()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_slot timestamptz;
  v_scope record;
  v_scope_count integer;
  v_enqueued_count integer := 0;
begin
  v_slot := (date_trunc('day', v_now at time zone 'UTC')
    + (floor(extract(hour from v_now at time zone 'UTC') / 6)::integer * 6) * interval '1 hour') at time zone 'UTC';

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'noitra:registry:due-scan-scheduler:' || v_slot::text, 0));

  select count(*)::integer into v_scope_count
    from (
      select distinct manifest.provider_id, manifest.coverage_scope_digest
        from public.registry_source_manifests manifest
       where manifest.approval_state = 'approved'
         and manifest.credential_role is null
    ) approved_scopes;

  if v_scope_count > 256 then
    raise exception 'REGISTRY_SCAN_SCHEDULE_SCOPE_LIMIT_EXCEEDED' using errcode = 'P0001';
  end if;

  for v_scope in
    select distinct manifest.provider_id, manifest.coverage_scope_digest
      from public.registry_source_manifests manifest
     where manifest.approval_state = 'approved'
       and manifest.credential_role is null
     order by manifest.provider_id, manifest.coverage_scope_digest
  loop
    if not exists (
      select 1 from public.registry_sync_jobs job
       where job.provider_id = v_scope.provider_id
         and job.source_scope_digest = v_scope.coverage_scope_digest
         and job.slot_at = v_slot
    ) then
      perform private.enqueue_registry_sync_job(
        v_scope.provider_id, v_scope.coverage_scope_digest, v_slot, v_now);
      v_enqueued_count := v_enqueued_count + 1;
    end if;
  end loop;

  return pg_catalog.jsonb_build_object(
    'schemaVersion', 1,
    'slotAtUtc', v_slot,
    'approvedScopeCount', v_scope_count,
    'enqueuedCount', v_enqueued_count
  );
end
$$;

revoke all on function private.enqueue_due_registry_sync_jobs_v1()
  from public, anon, authenticated, noitra_web, noitra_registry_publisher, noitra_registry_operator;
grant execute on function private.enqueue_due_registry_sync_jobs_v1()
  to noitra_worker, noitra_registry_scanner;

commit;
