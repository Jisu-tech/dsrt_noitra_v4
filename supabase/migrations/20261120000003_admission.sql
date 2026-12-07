create table public.input_snapshots (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 id uuid not null default gen_random_uuid(), schema_version integer not null check(schema_version>0),
 digest text not null check(digest ~ '^[0-9a-f]{64}$'), payload jsonb not null check(jsonb_typeof(payload)='object'),
 created_by uuid not null, created_at timestamptz not null default clock_timestamp(), primary key(workspace_id,id),
 foreign key(workspace_id,created_by) references public.memberships(workspace_id,user_id) on delete restrict
);
create table public.quotes (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 id uuid not null default gen_random_uuid(), user_id uuid not null,
 request_digest text not null check(request_digest ~ '^[0-9a-f]{64}$'), proposal jsonb not null check(jsonb_typeof(proposal)='object'), expires_at timestamptz not null,
 consumed_run_id uuid, pins jsonb not null check(jsonb_typeof(pins)='object'),
 limits jsonb not null check(jsonb_typeof(limits)='object'), created_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,id), foreign key(workspace_id,user_id) references public.memberships(workspace_id,user_id) on delete restrict
);
create table public.runs (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 id uuid not null default gen_random_uuid(), user_id uuid not null,
 kind text not null check(kind in ('work','war_soul','war_noitra')),
 status text not null check(status in ('queued','running','succeeded','incomplete','failed','cancelled')),
 status_version bigint not null default 1 check(status_version>0), input_id uuid not null, quote_id uuid not null,
 manifest_digest text not null check(manifest_digest ~ '^[0-9a-f]{64}$'), manifest jsonb not null check(jsonb_typeof(manifest)='object'),
 created_at timestamptz not null default clock_timestamp(), updated_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,id), unique(workspace_id,quote_id),
 foreign key(workspace_id,user_id) references public.memberships(workspace_id,user_id) on delete restrict,
 foreign key(workspace_id,input_id) references public.input_snapshots(workspace_id,id) on delete restrict,
 foreign key(workspace_id,quote_id) references public.quotes(workspace_id,id) on delete restrict
);
alter table public.quotes add constraint quotes_consumed_run_fk foreign key(workspace_id,consumed_run_id) references public.runs(workspace_id,id) on delete restrict;
create table public.run_lanes (
 workspace_id uuid not null, run_id uuid not null, id uuid not null default gen_random_uuid(),
 kind text not null check(kind in ('raw','soul','noitra')),
 status text not null check(status in ('queued','running','succeeded','failed','cancelled')),
 created_at timestamptz not null default clock_timestamp(), primary key(workspace_id,id), unique(workspace_id,run_id,kind),
 foreign key(workspace_id,run_id) references public.runs(workspace_id,id) on delete restrict
);
create table public.reservations (
 workspace_id uuid not null, run_id uuid not null, lane_id uuid not null, budget_account_id uuid not null,
 resource_unit text not null check(resource_unit in ('request','microdollar','token','concurrent_lane')),
 idempotency_key text not null check(length(idempotency_key) between 8 and 180),
 reserved_units bigint not null check(reserved_units>0), settled_units bigint check(settled_units>=0),
 state text not null check(state in ('held','settled','released','overage')),
 created_at timestamptz not null default clock_timestamp(), settled_at timestamptz,
 primary key(workspace_id,idempotency_key), unique(workspace_id,lane_id,budget_account_id,resource_unit),
 foreign key(workspace_id,run_id) references public.runs(workspace_id,id) on delete restrict,
 foreign key(workspace_id,lane_id) references public.run_lanes(workspace_id,id) on delete restrict,
 foreign key(workspace_id,budget_account_id) references public.budget_accounts(workspace_id,id) on delete restrict,
 check((state='held' and settled_units is null and settled_at is null) or (state<>'held' and settled_units is not null and settled_at is not null))
);
create table public.quote_rate_buckets (
 workspace_id uuid not null,
 user_id uuid not null,
 window_start timestamptz not null,
 request_count integer not null check(request_count>0),
 primary key(workspace_id,user_id),
 foreign key(workspace_id,user_id) references public.memberships(workspace_id,user_id) on delete restrict
);
create index runs_workspace_recent on public.runs(workspace_id,created_at desc,id desc);
create index quotes_expiry on public.quotes(expires_at) where consumed_run_id is null;
create trigger input_snapshots_append_only before update or delete on public.input_snapshots for each row execute function private.reject_append_only_change();
alter table public.input_snapshots enable row level security;
alter table public.quotes enable row level security;
alter table public.runs enable row level security;
alter table public.run_lanes enable row level security;
alter table public.reservations enable row level security;
alter table public.quote_rate_buckets enable row level security;
revoke all on public.input_snapshots,public.quotes,public.runs,public.run_lanes,public.reservations,public.quote_rate_buckets from public,anon,authenticated;

