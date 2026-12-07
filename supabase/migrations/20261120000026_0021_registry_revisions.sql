alter table public.deployment_revisions
 add column registry_provider_id uuid,
 add column model_identity_id uuid,
 add column surface_id text,
 add column endpoint_config_key text,
 add column upstream_route_id text,
 add column effective_region_scope text,
 add column revision_proof jsonb,
 add column capability_revision_id uuid,
 add column policy_revision_id uuid,
 add column natural_key_digest text,
 add column observed_at timestamptz,
 add column valid_until timestamptz,
 add column effective_time_precision text,
 add column effective_from timestamptz,
 add column effective_to timestamptz,
 add column effective_from_date date,
 add column effective_to_date date,
 add column effective_time_source_text text;

alter table public.deployment_revisions
 add constraint deployment_registry_provider_fk foreign key(registry_provider_id) references public.registry_providers(id) on delete restrict,
 add constraint deployment_model_identity_fk foreign key(registry_provider_id,model_identity_id,model_id) references public.provider_model_identities(provider_id,id,provider_model_id) on delete restrict,
 add constraint deployment_endpoint_config_fk foreign key(registry_provider_id,endpoint_config_key,surface_id) references public.registry_endpoint_configs(provider_id,config_key,surface_id) on delete restrict,
 add constraint deployment_registry_metadata_check check(
  (registry_provider_id is null and model_identity_id is null and surface_id is null and endpoint_config_key is null and
   effective_region_scope is null and revision_proof is null and capability_revision_id is null and policy_revision_id is null and
   natural_key_digest is null and observed_at is null and valid_until is null and effective_time_precision is null and effective_from is null and
   effective_to is null and effective_from_date is null and effective_to_date is null and effective_time_source_text is null)
  or
  (registry_provider_id is not null and model_identity_id is not null and surface_id is not null and endpoint_config_key is not null and
   effective_region_scope is not null and revision_proof is not null and jsonb_typeof(revision_proof)='object' and
   capability_revision_id is not null and policy_revision_id is not null and natural_key_digest is not null and
   natural_key_digest ~ '^[0-9a-f]{64}$' and observed_at is not null and valid_until is not null and valid_until>observed_at and
   effective_time_precision is not null and effective_time_precision in ('instant','day','unknown') and
   ((effective_time_precision='instant' and (effective_from is not null or effective_to is not null) and effective_from_date is null and effective_to_date is null and effective_time_source_text is null) or
    (effective_time_precision='day' and (effective_from_date is not null or effective_to_date is not null) and effective_from is null and effective_to is null and effective_time_source_text is null) or
    (effective_time_precision='unknown' and effective_from is null and effective_to is null and effective_from_date is null and effective_to_date is null)))
 ),
 add constraint deployment_effective_interval_check check(
  (effective_from is null or effective_to is null or effective_to>effective_from) and
  (effective_from_date is null or effective_to_date is null or effective_to_date>effective_from_date)
 );
create unique index deployment_registry_natural_key on public.deployment_revisions(registry_provider_id,natural_key_digest) where registry_provider_id is not null;
alter table public.deployment_revisions drop constraint deployment_revisions_lifecycle_state_check;
alter table public.deployment_revisions add constraint deployment_revisions_lifecycle_state_check
 check(lifecycle_state in ('candidate','verified','active','preview','sunset_scheduled','stale','retiring','retired','revoked'));

create table public.registry_deployment_observations (
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 observation_id uuid not null references public.registry_observations(id) on delete restrict,
 relation_kind text not null check(relation_kind in ('identity','lifecycle','route','policy')),
 primary key(deployment_revision_id,observation_id,relation_kind)
);
create table public.registry_lifecycle_events (
 id uuid primary key default gen_random_uuid(),
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 prior_state text not null check(prior_state in ('candidate','active','preview','sunset_scheduled','stale','retired','revoked')),
 resulting_state text not null check(resulting_state in ('candidate','active','preview','sunset_scheduled','stale','retired','revoked')),
 effective_at timestamptz,
 observed_at timestamptz not null,
 authority text not null check(authority in ('official_structured','official_notice','approved_probe','internal_control')),
 observation_id uuid references public.registry_observations(id) on delete restrict,
 reason_code text not null check(reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 created_at timestamptz not null default clock_timestamp(),
 check(prior_state<>resulting_state),
 check((authority='internal_control' and observation_id is null) or (authority<>'internal_control' and observation_id is not null))
);

create table public.registry_capability_revisions (
 id uuid primary key default gen_random_uuid(),
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 revision_digest text not null check(revision_digest ~ '^[0-9a-f]{64}$'),
 policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
 state text not null check(state in ('candidate','active','stale','retired','revoked')),
 observed_at timestamptz not null,
 valid_until timestamptz not null check(valid_until>observed_at),
 created_at timestamptz not null default clock_timestamp(),
 unique(deployment_revision_id,revision_digest),
 unique(deployment_revision_id,id)
);
alter table public.deployment_revisions add constraint deployment_capability_revision_fk
 foreign key(id,capability_revision_id) references public.registry_capability_revisions(deployment_revision_id,id) deferrable initially deferred;

create table public.registry_capability_assertions (
 capability_revision_id uuid not null references public.registry_capability_revisions(id) on delete restrict,
 capability_key text not null check(capability_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 status text not null check(status in ('supported','unknown','unsupported')),
 value jsonb,
 tested_at timestamptz,
 valid_until timestamptz,
 check((status='supported' and value is not null) or (status<>'supported' and value is null)),
 check(valid_until is null or tested_at is null or valid_until>tested_at),
 primary key(capability_revision_id,capability_key)
);
create table public.registry_capability_evidence (
 capability_revision_id uuid not null,
 capability_key text not null,
 observation_id uuid not null references public.registry_observations(id) on delete restrict,
 primary key(capability_revision_id,capability_key,observation_id),
 foreign key(capability_revision_id,capability_key) references public.registry_capability_assertions(capability_revision_id,capability_key) on delete restrict
);
create table public.registry_capability_revision_observations (
 capability_revision_id uuid not null references public.registry_capability_revisions(id) on delete restrict,
 observation_id uuid not null references public.registry_observations(id) on delete restrict,
 primary key(capability_revision_id,observation_id)
);

create table public.registry_alias_resolutions (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 alias text not null check(length(alias) between 1 and 512 and alias !~ '[[:cntrl:]]'),
 model_identity_id uuid not null,
 resolution_digest text not null check(resolution_digest ~ '^[0-9a-f]{64}$'),
 effective_time_precision text not null check(effective_time_precision in ('instant','day','unknown')),
 effective_from timestamptz,
 effective_to timestamptz,
 effective_from_date date,
 effective_to_date date,
 effective_time_source_text text check(effective_time_source_text is null or length(effective_time_source_text)<=256),
 observed_at timestamptz not null,
 created_at timestamptz not null default clock_timestamp(),
 check(effective_to is null or effective_from is null or effective_to>effective_from),
 check(effective_to_date is null or effective_from_date is null or effective_to_date>effective_from_date),
 check((effective_time_precision='instant' and (effective_from is not null or effective_to is not null) and effective_from_date is null and effective_to_date is null and effective_time_source_text is null) or
       (effective_time_precision='day' and (effective_from_date is not null or effective_to_date is not null) and effective_from is null and effective_to is null and effective_time_source_text is null) or
       (effective_time_precision='unknown' and effective_from is null and effective_to is null and effective_from_date is null and effective_to_date is null)),
 unique(provider_id,resolution_digest),
 foreign key(provider_id,model_identity_id) references public.provider_model_identities(provider_id,id) on delete restrict
);
create table public.registry_alias_observations (
 alias_resolution_id uuid not null references public.registry_alias_resolutions(id) on delete restrict,
 observation_id uuid not null references public.registry_observations(id) on delete restrict,
 primary key(alias_resolution_id,observation_id)
);

alter table public.tariff_revisions
 add column billing_route_digest text,
 add column region_scope text,
 add column sku text,
 add column account_cohort text,
 add column certainty text,
 add column tariff_state text,
 add column revision_digest text,
 add column charge_rules_digest text,
 add column effective_time_precision text,
 add column effective_from timestamptz,
 add column effective_to timestamptz,
 add column effective_from_date date,
 add column effective_to_date date,
 add column effective_time_source_text text;
alter table public.tariff_revisions drop constraint tariff_revisions_currency_check;
alter table public.tariff_revisions add constraint tariff_revisions_currency_check check(currency ~ '^[A-Z]{3}$');
alter table public.tariff_revisions add constraint tariff_registry_metadata_check check(
 (billing_route_digest is null and region_scope is null and sku is null and certainty is null and tariff_state is null and revision_digest is null and charge_rules_digest is null and
  effective_time_precision is null and effective_from is null and effective_to is null and effective_from_date is null and effective_to_date is null and effective_time_source_text is null)
 or
 (billing_route_digest is not null and billing_route_digest ~ '^[0-9a-f]{64}$' and
  region_scope is not null and region_scope ~ '^[a-z0-9][a-z0-9._:-]{0,127}$' and
  sku is not null and sku ~ '^[a-z0-9][a-z0-9._:-]{0,127}$' and
  certainty is not null and certainty in ('known','bounded','unknown') and
  tariff_state is not null and tariff_state in ('candidate','active','preview','sunset_scheduled','stale','retired','revoked') and
  revision_digest is not null and revision_digest ~ '^[0-9a-f]{64}$' and
  charge_rules_digest is not null and charge_rules_digest ~ '^[0-9a-f]{64}$' and effective_time_precision is not null and effective_time_precision in ('instant','day','unknown') and
  ((effective_time_precision='instant' and (effective_from is not null or effective_to is not null) and effective_from_date is null and effective_to_date is null and effective_time_source_text is null) or
   (effective_time_precision='day' and (effective_from_date is not null or effective_to_date is not null) and effective_from is null and effective_to is null and effective_time_source_text is null) or
   (effective_time_precision='unknown' and effective_from is null and effective_to is null and effective_from_date is null and effective_to_date is null)))
);
alter table public.tariff_revisions add constraint tariff_effective_interval_check check(
 (effective_from is null or effective_to is null or effective_to>effective_from) and
 (effective_from_date is null or effective_to_date is null or effective_to_date>effective_from_date)
);
alter table public.tariff_revisions add constraint tariff_deployment_revision_unique unique(deployment_revision_id,id);
create unique index tariff_registry_revision_digest on public.tariff_revisions(deployment_revision_id,revision_digest) where revision_digest is not null;
create table public.registry_tariff_rate_lines (
 tariff_revision_id uuid not null references public.tariff_revisions(id) on delete restrict,
 line_key text not null check(line_key ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 usage_unit text not null check(usage_unit in ('input_token','output_token','cached_input_token','reasoning_token','image','audio_second','request','tool_call','compute_second')),
 currency text not null check(currency ~ '^[A-Z]{3}$'),
 lower_micros_numerator numeric(24,0) not null check(lower_micros_numerator>=0),
 upper_micros_numerator numeric(24,0) not null check(upper_micros_numerator>=lower_micros_numerator),
 unit_denominator numeric(24,0) not null check(unit_denominator>0),
 evidence_observation_id uuid not null references public.registry_observations(id) on delete restrict,
 primary key(tariff_revision_id,line_key),
 unique(tariff_revision_id,line_key,usage_unit,currency)
);
create table public.registry_tariff_observations (
 tariff_revision_id uuid not null references public.tariff_revisions(id) on delete restrict,
 observation_id uuid not null references public.registry_observations(id) on delete restrict,
 primary key(tariff_revision_id,observation_id)
);

create table public.registry_provider_partitions (
 id uuid primary key default gen_random_uuid(),
 provider_id uuid not null references public.registry_providers(id) on delete restrict,
 scope_digest text not null check(scope_digest ~ '^[0-9a-f]{64}$'),
 partition_digest text not null check(partition_digest ~ '^[0-9a-f]{64}$'),
 completeness text not null check(completeness in ('complete','partial')),
 completed_at timestamptz not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(provider_id,scope_digest,partition_digest),
 unique(provider_id,id)
);
create table public.registry_partition_deployments (
 partition_id uuid not null references public.registry_provider_partitions(id) on delete restrict,
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 capability_revision_id uuid not null,
 tariff_revision_id uuid not null references public.tariff_revisions(id) on delete restrict,
 selection_state text not null check(selection_state in ('eligible','candidate','excluded')),
 exclusion_code text,
 primary key(partition_id,deployment_revision_id),
 check((selection_state='eligible' and exclusion_code is null) or (selection_state<>'eligible' and exclusion_code is not null)),
 foreign key(deployment_revision_id,capability_revision_id) references public.registry_capability_revisions(deployment_revision_id,id) on delete restrict,
 foreign key(deployment_revision_id,tariff_revision_id) references public.tariff_revisions(deployment_revision_id,id) on delete restrict
);
create table public.registry_partition_observations (
 partition_id uuid not null references public.registry_provider_partitions(id) on delete restrict,
 observation_id uuid not null references public.registry_observations(id) on delete restrict,
 primary key(partition_id,observation_id)
);
create table public.catalog_snapshot_partitions (
 catalog_snapshot_id uuid not null references public.catalog_snapshots(id) on delete restrict,
 provider_id uuid not null,
 partition_id uuid not null,
 partition_digest text not null check(partition_digest ~ '^[0-9a-f]{64}$'),
 primary key(catalog_snapshot_id,provider_id),
 unique(catalog_snapshot_id,partition_id),
 foreign key(provider_id,partition_id) references public.registry_provider_partitions(provider_id,id) on delete restrict
);

create trigger registry_deployment_observations_append_only before update or delete on public.registry_deployment_observations for each row execute function private.reject_append_only_change();
create trigger registry_lifecycle_events_append_only before update or delete on public.registry_lifecycle_events for each row execute function private.reject_append_only_change();
create trigger registry_capability_revisions_append_only before update or delete on public.registry_capability_revisions for each row execute function private.reject_append_only_change();
create trigger registry_capability_assertions_append_only before update or delete on public.registry_capability_assertions for each row execute function private.reject_append_only_change();
create trigger registry_capability_evidence_append_only before update or delete on public.registry_capability_evidence for each row execute function private.reject_append_only_change();
create trigger registry_capability_revision_observations_append_only before update or delete on public.registry_capability_revision_observations for each row execute function private.reject_append_only_change();
create trigger registry_alias_resolutions_append_only before update or delete on public.registry_alias_resolutions for each row execute function private.reject_append_only_change();
create trigger registry_alias_observations_append_only before update or delete on public.registry_alias_observations for each row execute function private.reject_append_only_change();
create trigger registry_tariff_rate_lines_append_only before update or delete on public.registry_tariff_rate_lines for each row execute function private.reject_append_only_change();
create trigger registry_tariff_observations_append_only before update or delete on public.registry_tariff_observations for each row execute function private.reject_append_only_change();
create trigger registry_provider_partitions_append_only before update or delete on public.registry_provider_partitions for each row execute function private.reject_append_only_change();
create trigger registry_partition_deployments_append_only before update or delete on public.registry_partition_deployments for each row execute function private.reject_append_only_change();
create trigger registry_partition_observations_append_only before update or delete on public.registry_partition_observations for each row execute function private.reject_append_only_change();
create trigger catalog_snapshot_partitions_append_only before update or delete on public.catalog_snapshot_partitions for each row execute function private.reject_append_only_change();

alter table public.registry_deployment_observations enable row level security;
alter table public.registry_lifecycle_events enable row level security;
alter table public.registry_capability_revisions enable row level security;
alter table public.registry_capability_assertions enable row level security;
alter table public.registry_capability_evidence enable row level security;
alter table public.registry_capability_revision_observations enable row level security;
alter table public.registry_alias_resolutions enable row level security;
alter table public.registry_alias_observations enable row level security;
alter table public.registry_tariff_rate_lines enable row level security;
alter table public.registry_tariff_observations enable row level security;
alter table public.registry_provider_partitions enable row level security;
alter table public.registry_partition_deployments enable row level security;
alter table public.registry_partition_observations enable row level security;
alter table public.catalog_snapshot_partitions enable row level security;
revoke all on public.registry_deployment_observations,public.registry_lifecycle_events,public.registry_capability_revisions,public.registry_capability_assertions,public.registry_capability_evidence,
 public.registry_capability_revision_observations,public.registry_alias_resolutions,public.registry_alias_observations,public.registry_tariff_rate_lines,
 public.registry_tariff_observations,public.registry_provider_partitions,public.registry_partition_deployments,public.registry_partition_observations,
 public.catalog_snapshot_partitions from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert,update on public.deployment_revisions,public.tariff_revisions,public.registry_deployment_observations,public.registry_lifecycle_events,public.registry_capability_revisions,
 public.registry_capability_assertions,public.registry_capability_evidence,public.registry_capability_revision_observations,public.registry_alias_resolutions,
 public.registry_alias_observations,public.registry_tariff_rate_lines,public.registry_tariff_observations,public.registry_provider_partitions,
 public.registry_partition_deployments,public.registry_partition_observations,public.catalog_snapshot_partitions to noitra_rpc_owner;
