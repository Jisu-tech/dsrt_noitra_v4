create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table public.workspaces (
 id uuid primary key default gen_random_uuid(),
 name text not null check (length(name) between 1 and 120),
 state text not null default 'active' check (state in ('active','suspended','closed')),
 entitlement_revision bigint not null default 1 check (entitlement_revision > 0),
 created_at timestamptz not null default clock_timestamp()
);
create table public.memberships (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 user_id uuid not null references auth.users(id) on delete restrict,
 role text not null check (role in ('owner','admin','member','viewer')),
 state text not null default 'active' check (state in ('invited','active','suspended','revoked')),
 epoch bigint not null default 1 check (epoch > 0),
 created_at timestamptz not null default clock_timestamp(),
 primary key (workspace_id,user_id)
);
create table public.mode_entitlements (
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 kind text not null check (kind in ('work','war_soul','war_noitra')),
 enabled boolean not null default false,
 primary key (workspace_id,kind)
);

create function private.reject_append_only_change()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
 raise exception 'APPEND_ONLY_RECORD' using errcode='P0001';
end $$;

alter table public.workspaces enable row level security;
alter table public.memberships enable row level security;
alter table public.mode_entitlements enable row level security;
revoke all on public.workspaces,public.memberships,public.mode_entitlements from public,anon,authenticated;


