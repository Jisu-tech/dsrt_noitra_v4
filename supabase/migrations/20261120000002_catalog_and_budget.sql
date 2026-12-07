create table public.catalog_snapshots (
 id uuid primary key default gen_random_uuid(),
 revision text not null unique,
 source_digest text not null check (source_digest ~ '^[0-9a-f]{64}$'),
 published_at timestamptz not null,
 expires_at timestamptz not null check (expires_at > published_at),
 created_at timestamptz not null default clock_timestamp()
);
create table public.deployment_revisions (
 id uuid primary key default gen_random_uuid(),
 catalog_snapshot_id uuid not null references public.catalog_snapshots(id) on delete restrict,
 provider_id text not null,
 model_id text not null,
 label text not null,
 endpoint_origin text not null check (endpoint_origin ~ '^https://'),
 region text not null,
 deployment_fingerprint text not null,
 lifecycle_state text not null check (lifecycle_state in ('candidate','verified','retiring','revoked')),
 capability_digest text not null check (capability_digest ~ '^[0-9a-f]{64}$'),
 evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence)='object'),
 created_at timestamptz not null default clock_timestamp(),
 unique(catalog_snapshot_id,provider_id,model_id,deployment_fingerprint)
);
create table public.policy_revisions (
 id uuid primary key default gen_random_uuid(), revision text not null unique,
 digest text not null check (digest ~ '^[0-9a-f]{64}$'),
 state text not null check (state in ('proposed','approved','retired')),
 policy jsonb not null check (jsonb_typeof(policy)='object'),
 created_at timestamptz not null default clock_timestamp()
);
create table public.tariff_revisions (
 id uuid primary key default gen_random_uuid(),
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 revision text not null, currency text not null default 'USD' check (currency='USD'),
 input_microusd_per_token bigint check (input_microusd_per_token>=0),
 output_microusd_per_token bigint check (output_microusd_per_token>=0),
 other_units jsonb not null default '{}'::jsonb check (jsonb_typeof(other_units)='object'),
 source_uri text not null, observed_at timestamptz not null, expires_at timestamptz not null check (expires_at>observed_at),
 created_at timestamptz not null default clock_timestamp(), unique(deployment_revision_id,revision)
);
create table public.route_controls (
 id uuid primary key default gen_random_uuid(),
 deployment_revision_id uuid not null unique references public.deployment_revisions(id) on delete restrict,
 enabled boolean not null default false, epoch bigint not null default 1 check (epoch>0),
 max_concurrency integer not null default 1 check (max_concurrency>0),
 updated_at timestamptz not null default clock_timestamp()
);
create table public.credential_handles (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 id uuid not null default gen_random_uuid(), owner_id uuid not null,
 provider_id text not null, secret_ref text not null check (length(secret_ref) between 8 and 256),
 epoch bigint not null default 1 check (epoch>0), state text not null check (state in ('active','revoked','expired')),
 created_at timestamptz not null default clock_timestamp(), primary key(workspace_id,id),
 foreign key(workspace_id,owner_id) references public.memberships(workspace_id,user_id) on delete restrict
);
create table public.budget_accounts (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 id uuid not null default gen_random_uuid(), payer_ref text not null,
 resource_unit text not null check (resource_unit in ('request','microdollar','token','concurrent_lane')),
 period_start timestamptz not null, period_end timestamptz not null check (period_end>period_start),
 limit_units bigint not null check (limit_units>=0), held_units bigint not null default 0 check (held_units>=0),
 spent_units bigint not null default 0 check (spent_units>=0), revision bigint not null default 1 check (revision>0),
 check (held_units + spent_units <= limit_units),
 primary key(workspace_id,id), unique(workspace_id,payer_ref,resource_unit,period_start,period_end)
);
create index budget_accounts_scope on public.budget_accounts(workspace_id,payer_ref,resource_unit,period_end);

create trigger catalog_snapshots_append_only before update or delete on public.catalog_snapshots for each row execute function private.reject_append_only_change();
create trigger deployment_revisions_append_only before update or delete on public.deployment_revisions for each row execute function private.reject_append_only_change();
create trigger policy_revisions_append_only before update or delete on public.policy_revisions for each row execute function private.reject_append_only_change();
create trigger tariff_revisions_append_only before update or delete on public.tariff_revisions for each row execute function private.reject_append_only_change();

alter table public.catalog_snapshots enable row level security;
alter table public.deployment_revisions enable row level security;
alter table public.policy_revisions enable row level security;
alter table public.tariff_revisions enable row level security;
alter table public.route_controls enable row level security;
alter table public.credential_handles enable row level security;
alter table public.budget_accounts enable row level security;
revoke all on public.catalog_snapshots,public.deployment_revisions,public.policy_revisions,public.tariff_revisions,public.route_controls,public.credential_handles,public.budget_accounts from public,anon,authenticated;
