create function private.registry_paths_valid(p_paths text[])
returns boolean language sql immutable set search_path='' as $$
 select coalesce(cardinality(p_paths) between 1 and 64 and
   (select bool_and(path ~ '^/[A-Za-z0-9._~!$&()*+,;=:@%/-]*$') from unnest(p_paths) as item(path)),false)
$$;
revoke all on function private.registry_paths_valid(text[]) from public,anon,authenticated,noitra_web,noitra_worker;
grant execute on function private.registry_paths_valid(text[]) to noitra_rpc_owner;

create table public.registry_providers (
 id uuid primary key default gen_random_uuid(),
 provider_key text not null unique check(provider_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 display_name text not null check(length(display_name) between 1 and 200),
 created_at timestamptz not null default clock_timestamp()
);

create table public.registry_model_families (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 family_key text not null check(family_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 display_name text not null check(length(display_name) between 1 and 200),
 created_at timestamptz not null default clock_timestamp(),
 unique(provider_id,family_key),
 unique(provider_id,id)
);

create table public.provider_model_identities (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 family_id uuid not null,
 provider_model_id text not null check(length(provider_model_id) between 1 and 512 and provider_model_id !~ '[[:cntrl:]]'),
 created_at timestamptz not null default clock_timestamp(),
 unique(provider_id,provider_model_id),
 unique(provider_id,id),
 unique(provider_id,id,provider_model_id),
 foreign key(provider_id,family_id) references public.registry_model_families(provider_id,id) on delete restrict
);

create table public.registry_endpoint_configs (
 config_key text primary key check(config_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 surface_id text not null check(surface_id ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 endpoint_origin text not null check(endpoint_origin ~ '^https://[^/?#@]+$'),
 host text not null check(host=lower(host) and host !~ '[/@?#:]' and length(host) between 1 and 253),
 allowed_path_prefixes text[] not null check(private.registry_paths_valid(allowed_path_prefixes)),
 route_policy_digest text not null check(route_policy_digest ~ '^[0-9a-f]{64}$'),
 config_digest text not null check(config_digest ~ '^[0-9a-f]{64}$'),
 approval_state text not null check(approval_state in ('proposed','approved','retired')),
 created_at timestamptz not null default clock_timestamp(),
 check(endpoint_origin='https://'||host),
 unique(provider_id,config_key),
 unique(provider_id,config_key,surface_id)
);

create table public.registry_source_manifests (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 source_key text not null check(source_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 revision text not null check(length(revision) between 1 and 128),
 approval_state text not null check(approval_state in ('proposed','approved','retired')),
 host text not null check(host=lower(host) and host !~ '[/@?#:]' and length(host) between 1 and 253),
 paths text[] not null check(private.registry_paths_valid(paths)),
 credential_role text check(credential_role is null or credential_role ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 response_schema_revision text not null check(response_schema_revision ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 coverage_scope_digest text not null check(coverage_scope_digest ~ '^[0-9a-f]{64}$'),
 pagination jsonb not null check(jsonb_typeof(pagination)='object'),
 request_timeout_ms integer not null check(request_timeout_ms between 100 and 30000),
 max_pages integer not null check(max_pages between 1 and 50),
 max_decoded_bytes integer not null check(max_decoded_bytes between 1 and 5242880),
 manifest_digest text not null check(manifest_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 unique(provider_id,source_key,revision),
 unique(provider_id,id)
);

create table public.registry_observations (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null,
 source_manifest_id uuid not null,
 source_key text not null check(source_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 scope_digest text not null check(scope_digest ~ '^[0-9a-f]{64}$'),
 source_type text not null check(source_type in ('inventory','lifecycle_notice','documentation','account_agreement','synthetic_probe','internal_policy')),
 verified_uri text not null check(verified_uri ~ '^https://[^/?#@]+/[^?#]*$'),
 fetched_at timestamptz not null,
 effective_time_precision text not null check(effective_time_precision in ('instant','day','unknown')),
 effective_from timestamptz,
 effective_to timestamptz,
 effective_from_date date,
 effective_to_date date,
 effective_time_source_text text check(effective_time_source_text is null or length(effective_time_source_text)<=256),
 captured_payload_digest text not null check(captured_payload_digest ~ '^[0-9a-f]{64}$'),
 private_capture_ref text not null check(length(private_capture_ref) between 1 and 512),
 parser_revision text not null check(parser_revision ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 authority text not null check(authority in ('official_structured','official_notice','approved_probe','internal_control')),
 coverage_status text not null check(coverage_status in ('complete','partial','failed','not_applicable')),
 coverage_digest text check(coverage_digest is null or coverage_digest ~ '^[0-9a-f]{64}$'),
 recorded_at timestamptz not null default clock_timestamp(),
 check(effective_to is null or effective_from is null or effective_to>effective_from),
 check(effective_to_date is null or effective_from_date is null or effective_to_date>effective_from_date),
 check((effective_time_precision='instant' and (effective_from is not null or effective_to is not null) and effective_from_date is null and effective_to_date is null and effective_time_source_text is null) or
       (effective_time_precision='day' and (effective_from_date is not null or effective_to_date is not null) and effective_from is null and effective_to is null and effective_time_source_text is null) or
       (effective_time_precision='unknown' and effective_from is null and effective_to is null and effective_from_date is null and effective_to_date is null)),
 unique(provider_id,id),
 foreign key(provider_id,source_manifest_id) references public.registry_source_manifests(provider_id,id) on delete restrict
);

create table public.registry_sync_jobs (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 source_scope_digest text not null check(source_scope_digest ~ '^[0-9a-f]{64}$'),
 slot_at timestamptz not null check(date_part('minute',slot_at at time zone 'UTC')=0 and date_part('hour',slot_at at time zone 'UTC') in (0,6,12,18)),
 ready_at timestamptz not null default clock_timestamp(),
 state text not null check(state in ('ready','leased','succeeded','failed','cancelled')),
 lease_owner uuid,
 lease_until timestamptz,
 fence bigint not null default 0 check(fence>=0),
 attempts integer not null default 0 check(attempts between 0 and 100),
 last_error_code text check(last_error_code is null or last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 unique(provider_id,source_scope_digest,slot_at),
 check((state='leased' and lease_owner is not null and lease_until is not null) or (state<>'leased' and lease_owner is null and lease_until is null))
);
create index registry_sync_jobs_ready on public.registry_sync_jobs(ready_at,created_at) where state='ready';
create index registry_sync_jobs_expired on public.registry_sync_jobs(lease_until,created_at) where state='leased';
create table public.registry_sync_events (
 id uuid primary key default gen_random_uuid(),
 sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
 fence bigint not null check(fence>=0),
 event_type text not null check(event_type in ('queued','claimed','retry_scheduled','failed','lease_expired','published')),
 reason_code text check(reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 actor_id uuid,
 created_at timestamptz not null default clock_timestamp(),
 check((event_type in ('retry_scheduled','failed','lease_expired') and reason_code is not null) or event_type not in ('retry_scheduled','failed','lease_expired'))
);

create table public.registry_staging_pages (
 sync_job_id uuid not null references public.registry_sync_jobs(id) on delete restrict,
 fence bigint not null check(fence>0),
 source_manifest_id uuid not null references public.registry_source_manifests(id) on delete restrict,
 page_index integer not null check(page_index between 0 and 49),
 request_cursor_digest text check(request_cursor_digest is null or request_cursor_digest ~ '^[0-9a-f]{64}$'),
 response_digest text not null check(response_digest ~ '^[0-9a-f]{64}$'),
 observation_id uuid not null references public.registry_observations(id) on delete restrict,
 item_count integer not null check(item_count between 0 and 100000),
 next_cursor_digest text check(next_cursor_digest is null or next_cursor_digest ~ '^[0-9a-f]{64}$'),
 staged_at timestamptz not null default clock_timestamp(),
 primary key(sync_job_id,fence,source_manifest_id,page_index)
);

create table public.registry_source_heads (
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 source_scope_digest text not null check(source_scope_digest ~ '^[0-9a-f]{64}$'),
 last_attempt_observation_id uuid references public.registry_observations(id) on delete restrict,
 last_complete_observation_id uuid references public.registry_observations(id) on delete restrict,
 last_complete_at timestamptz,
 status text not null check(status in ('unknown','fresh','stale','partial','failed','quarantined')),
 head_version bigint not null default 0 check(head_version>=0),
 updated_at timestamptz not null default clock_timestamp(),
 primary key(provider_id,source_scope_digest)
);

create trigger registry_providers_append_only before update or delete on public.registry_providers for each row execute function private.reject_append_only_change();
create trigger registry_model_families_append_only before update or delete on public.registry_model_families for each row execute function private.reject_append_only_change();
create trigger provider_model_identities_append_only before update or delete on public.provider_model_identities for each row execute function private.reject_append_only_change();
create trigger registry_endpoint_configs_append_only before update or delete on public.registry_endpoint_configs for each row execute function private.reject_append_only_change();
create trigger registry_source_manifests_append_only before update or delete on public.registry_source_manifests for each row execute function private.reject_append_only_change();
create trigger registry_observations_append_only before update or delete on public.registry_observations for each row execute function private.reject_append_only_change();
create trigger registry_staging_pages_append_only before update or delete on public.registry_staging_pages for each row execute function private.reject_append_only_change();

alter table public.registry_providers enable row level security;
alter table public.registry_model_families enable row level security;
alter table public.provider_model_identities enable row level security;
alter table public.registry_endpoint_configs enable row level security;
alter table public.registry_source_manifests enable row level security;
alter table public.registry_observations enable row level security;
alter table public.registry_sync_jobs enable row level security;
alter table public.registry_sync_events enable row level security;
alter table public.registry_staging_pages enable row level security;
alter table public.registry_source_heads enable row level security;
revoke all on public.registry_providers,public.registry_model_families,public.provider_model_identities,public.registry_endpoint_configs,public.registry_source_manifests,
 public.registry_observations,public.registry_sync_jobs,public.registry_sync_events,public.registry_staging_pages,public.registry_source_heads from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert,update on public.registry_providers,public.registry_model_families,public.provider_model_identities,public.registry_endpoint_configs,public.registry_source_manifests,
 public.registry_observations,public.registry_sync_jobs,public.registry_sync_events,public.registry_staging_pages,public.registry_source_heads to noitra_rpc_owner;
create trigger registry_sync_events_append_only before update or delete on public.registry_sync_events for each row execute function private.reject_append_only_change();
