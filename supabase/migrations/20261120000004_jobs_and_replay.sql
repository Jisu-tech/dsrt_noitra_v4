create table public.submission_keys (
 workspace_id uuid not null, user_id uuid not null,
 operation text not null check(operation in ('work','war_soul','war_noitra')),
 key text not null check(length(key) between 8 and 180),
 request_digest text not null check(request_digest ~ '^[0-9a-f]{64}$'),
 run_id uuid, receipt jsonb, retain_until timestamptz not null,
 created_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,user_id,operation,key),
 foreign key(workspace_id,user_id) references public.memberships(workspace_id,user_id) on delete restrict,
 foreign key(workspace_id,run_id) references public.runs(workspace_id,id) on delete restrict,
 check((run_id is null and receipt is null) or (run_id is not null and receipt is not null))
);
create table public.run_events (
 workspace_id uuid not null, run_id uuid not null, seq bigint not null check(seq>0),
 kind text not null check(length(kind) between 1 and 80),
 payload jsonb not null check(jsonb_typeof(payload)='object'), created_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,run_id,seq),
 foreign key(workspace_id,run_id) references public.runs(workspace_id,id) on delete restrict
);
create table public.jobs (
 workspace_id uuid not null, run_id uuid not null, lane_id uuid not null,
 kind text not null check(kind in ('raw','soul','noitra')),
 ready_at timestamptz not null default clock_timestamp(),
 state text not null check(state in ('ready','leased','completed','failed','cancelled')),
 lease_owner uuid, lease_until timestamptz, fence bigint not null default 0 check(fence>=0),
 attempts integer not null default 0 check(attempts>=0), created_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,run_id,lane_id),
 foreign key(workspace_id,run_id) references public.runs(workspace_id,id) on delete restrict,
 foreign key(workspace_id,lane_id) references public.run_lanes(workspace_id,id) on delete restrict,
 check((state='leased' and lease_owner is not null and lease_until is not null) or (state<>'leased' and lease_owner is null and lease_until is null))
);
create index jobs_ready on public.jobs(ready_at,workspace_id,run_id) where state='ready';
create index jobs_expired_lease on public.jobs(lease_until,workspace_id,run_id) where state='leased';
create index events_after_cursor on public.run_events(workspace_id,run_id,seq);
alter table public.submission_keys enable row level security;
alter table public.run_events enable row level security;
alter table public.jobs enable row level security;
revoke all on public.submission_keys,public.run_events,public.jobs from public,anon,authenticated;
create trigger run_events_append_only before update or delete on public.run_events for each row execute function private.reject_append_only_change();
