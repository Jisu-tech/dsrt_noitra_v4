-- N4-03 immutable assessment attempts and one winning result per stage generation.

alter table public.run_lanes
  add constraint run_lanes_workspace_run_id_unique unique (workspace_id, run_id, id);

create table public.assessment_stage_results (
  workspace_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  attempt_id uuid not null default gen_random_uuid(),
  lease_fence bigint not null check (lease_fence > 0),
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
  taxonomy_revision_id uuid not null references public.assessment_taxonomy_revisions(id) on delete restrict,
  method text not null check (method in ('deterministic', 'assisted')),
  disposition text not null check (disposition in (
    'proceed', 'proceed_with_assumption', 'conditional', 'clarify', 'defer',
    'partial', 'restrict', 'deny', 'blocked', 'failed'
  )),
  body_digest text check (body_digest is null or body_digest ~ '^[0-9a-f]{64}$'),
  body jsonb check (body is null or jsonb_typeof(body) = 'object'),
  protected_content_ref text check (protected_content_ref is null or length(protected_content_ref) between 1 and 512),
  reason_category text check (reason_category is null or reason_category ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  is_winner boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, attempt_id),
  unique (workspace_id, run_id, lane_id, stage_generation, lease_fence),
  foreign key (workspace_id, run_id, lane_id)
    references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  check (
    (body is not null and protected_content_ref is null and body_digest is not null)
    or (body is null and protected_content_ref is not null and body_digest is not null)
    or (body is null and protected_content_ref is null and body_digest is null)
  ),
  check ((disposition in ('blocked', 'failed') and reason_category is not null) or disposition not in ('blocked', 'failed')),
  check (not is_winner or disposition not in ('blocked', 'failed'))
);

create unique index assessment_stage_one_winner
  on public.assessment_stage_results(workspace_id, run_id, lane_id, stage_generation)
  where is_winner;
create index assessment_stage_history
  on public.assessment_stage_results(workspace_id, run_id, lane_id, stage_generation, created_at, attempt_id);

create function private.reject_assessment_stage_result_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;

create trigger assessment_stage_results_append_only
  before update or delete on public.assessment_stage_results
  for each row execute function private.reject_assessment_stage_result_change();

alter table public.assessment_stage_results enable row level security;
revoke all on public.assessment_stage_results from public, anon, authenticated;
revoke all on function private.reject_assessment_stage_result_change() from public, anon, authenticated;

grant usage on schema public, private to noitra_rpc_owner, noitra_worker;
grant select, insert on public.assessment_stage_results to noitra_rpc_owner;
grant select on public.run_lanes, public.runs, public.policy_revisions,
  public.assessment_taxonomy_revisions, public.assessment_policy_live_status to noitra_rpc_owner;
