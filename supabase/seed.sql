insert into public.policy_revisions(revision,digest,state,policy)
select 'local-fixture-v1',
       encode(extensions.digest(convert_to(p::text,'UTF8'),'sha256'),'hex'),
       'approved',p
from (select jsonb_build_object('profile','fixture','providerCalls',false,'externalEgress',false,'purpose','plumbing-only','fixturePayerRef','local-fixture','limits',jsonb_build_object('quotesPerMinute',30)) as p) x
on conflict (revision) do nothing;

-- Explicit local fixture-only intake limits. Production policy revisions must receive
-- separately reviewed limits; do not reuse these values for a live tenant.
insert into private.intake_policy_limits (
  policy_revision,max_file_bytes,max_attachments_per_task,max_combined_original_bytes,
  max_active_uploads_per_principal,max_inflight_bytes_per_principal,
  max_active_uploads_per_workspace,max_inflight_bytes_per_workspace,
  max_stored_bytes_per_principal,max_stored_bytes_per_workspace,
  max_create_requests_per_minute,create_ttl_seconds,receiving_lease_seconds
)
select 'local-fixture-v1',8388608,4,25165824,4,67108864,4,67108864,
  536870912,536870912,30,900,60
where exists (select 1 from public.policy_revisions where revision='local-fixture-v1' and state='approved')
on conflict (policy_revision) do nothing;
