-- N4-04 frozen per-run scopes, retrieval rounds, packs, source refs, and citations.

alter table private.memory_consent
  add constraint memory_consent_epoch_identity_unique unique (workspace_id, principal_id, consent_epoch);
alter table private.context_chunks
  add constraint context_chunks_content_locator_unique
  unique (workspace_id, chunk_id, source_version_id, representation_id, excerpt_digest, start_byte, end_byte);
alter table private.context_media_descriptors
  add constraint context_media_identity_unique
  unique (workspace_id, media_id, source_version_id, representation_id, representation_digest);

create table private.context_scopes (
  workspace_id uuid not null,
  scope_id uuid not null default gen_random_uuid(),
  principal_id uuid not null,
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  membership_epoch bigint not null check (membership_epoch > 0),
  mode text not null check (mode in ('work', 'war_soul', 'war_noitra')),
  lane_kind text not null check (lane_kind in ('soul', 'noitra')),
  intake_digest text not null check (intake_digest ~ '^[0-9a-f]{64}$'),
  assessment_digest text not null check (assessment_digest ~ '^[0-9a-f]{64}$'),
  policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
  scope_digest text not null check (scope_digest ~ '^[0-9a-f]{64}$'),
  scope_body jsonb not null check (jsonb_typeof(scope_body) = 'object'
    and octet_length(convert_to(scope_body::text, 'UTF8')) <= 32768),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 32768),
  admission_reference_time timestamptz not null,
  history_cutoff timestamptz,
  memory_consent_epoch bigint check (memory_consent_epoch is null or memory_consent_epoch > 0),
  external_policy_revision text check (external_policy_revision is null or length(external_policy_revision) between 1 and 128),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, scope_id),
  unique (workspace_id, run_id, lane_id, stage_generation),
  unique (workspace_id, scope_id, run_id),
  unique (workspace_id, scope_id, run_id, lane_id, stage_generation),
  unique (workspace_id, scope_id, principal_id),
  foreign key (workspace_id, principal_id) references public.memberships(workspace_id, user_id) on delete restrict,
  foreign key (workspace_id, run_id, lane_id) references public.run_lanes(workspace_id, run_id, id) on delete restrict,
  foreign key (workspace_id, run_id, principal_id) references public.runs(workspace_id, id, user_id) on delete restrict,
  foreign key (workspace_id, principal_id, memory_consent_epoch)
    references private.memory_consent(workspace_id, principal_id, consent_epoch) on delete restrict,
  check ((mode = 'work' and lane_kind = 'noitra')
      or (mode = 'war_soul' and lane_kind = 'soul')
      or (mode = 'war_noitra' and lane_kind = 'noitra')),
  check ((history_cutoff is not null) =
      (jsonb_path_exists(scope_body, '$.members[*] ? (@.source.kind == "turn")'))),
  check ((memory_consent_epoch is not null) =
      (jsonb_path_exists(scope_body, '$.members[*] ? (@.source.kind == "memory")'))),
  check ((external_policy_revision is not null) =
      (jsonb_path_exists(scope_body, '$.members[*] ? (@.source.kind == "external")'))),
  check (convert_from(canonical_body, 'UTF8')::jsonb = scope_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = scope_digest)
);

create table private.context_scope_members (
  workspace_id uuid not null,
  scope_id uuid not null,
  run_id uuid not null,
  scope_ordinal smallint not null check (scope_ordinal between 0 and 63),
  source_version_id uuid not null,
  representation_id uuid not null,
  representation_digest text not null check (representation_digest ~ '^[0-9a-f]{64}$'),
  source_access_epoch bigint not null check (source_access_epoch >= 0),
  principal_id uuid not null,
  admission_class text not null check (admission_class in (
    'task_input', 'attachment', 'history', 'memory_opt_in', 'external_common', 'external_admitted'
  )),
  primary key (workspace_id, scope_id, scope_ordinal),
  unique (workspace_id, scope_id, source_version_id),
  unique (workspace_id, scope_id, scope_ordinal, source_version_id),
  unique (workspace_id, scope_id, source_version_id, representation_id, representation_digest, source_access_epoch),
  foreign key (workspace_id, scope_id, run_id)
    references private.context_scopes(workspace_id, scope_id, run_id) on delete restrict,
  foreign key (workspace_id, scope_id, principal_id)
    references private.context_scopes(workspace_id, scope_id, principal_id) on delete restrict,
  foreign key (workspace_id, source_version_id, representation_id, representation_digest, source_access_epoch)
    references private.context_source_versions(workspace_id, source_version_id, representation_id, representation_digest, source_access_epoch) on delete restrict
);
create index context_scope_members_by_objective
  on private.context_scope_members(workspace_id, run_id, scope_id, scope_ordinal);
create index context_scope_members_by_source
  on private.context_scope_members(workspace_id, source_version_id, scope_id);

create table private.context_scope_member_purposes (
  workspace_id uuid not null,
  scope_id uuid not null,
  scope_ordinal smallint not null,
  source_version_id uuid not null,
  principal_id uuid not null,
  grant_id uuid not null,
  grant_epoch bigint not null check (grant_epoch > 0),
  purpose text not null check (purpose in ('retrieval', 'planning', 'execution', 'verification', 'citation')),
  primary key (workspace_id, scope_id, scope_ordinal, purpose),
  foreign key (workspace_id, scope_id, scope_ordinal)
    references private.context_scope_members(workspace_id, scope_id, scope_ordinal) on delete restrict,
  foreign key (workspace_id, scope_id, principal_id)
    references private.context_scopes(workspace_id, scope_id, principal_id) on delete restrict,
  foreign key (workspace_id, scope_id, scope_ordinal, source_version_id)
    references private.context_scope_members(workspace_id, scope_id, scope_ordinal, source_version_id) on delete restrict,
  foreign key (workspace_id, source_version_id, grant_id, grant_epoch, principal_id)
    references private.context_source_grant_events(workspace_id, source_version_id, grant_id, grant_epoch, principal_id) on delete restrict
);

create table private.context_scope_objectives (
  workspace_id uuid not null,
  scope_id uuid not null,
  run_id uuid not null,
  objective_id text not null check (length(objective_id) between 1 and 128),
  primary key (workspace_id, scope_id, objective_id),
  foreign key (workspace_id, scope_id, run_id)
    references private.context_scopes(workspace_id, scope_id, run_id) on delete restrict
);

create table private.context_scope_member_objectives (
  workspace_id uuid not null,
  scope_id uuid not null,
  run_id uuid not null,
  scope_ordinal smallint not null,
  source_version_id uuid not null,
  objective_id text not null check (length(objective_id) between 1 and 128),
  primary key (workspace_id, scope_id, scope_ordinal, objective_id),
  foreign key (workspace_id, scope_id, run_id)
    references private.context_scopes(workspace_id, scope_id, run_id) on delete restrict,
  foreign key (workspace_id, scope_id, scope_ordinal, source_version_id)
    references private.context_scope_members(workspace_id, scope_id, scope_ordinal, source_version_id) on delete restrict,
  foreign key (workspace_id, scope_id, objective_id)
    references private.context_scope_objectives(workspace_id, scope_id, objective_id) on delete restrict,
  unique (workspace_id, scope_id, source_version_id, objective_id)
);
create index context_scope_objective_lookup
  on private.context_scope_member_objectives(workspace_id, run_id, scope_id, objective_id);

create table private.context_rounds (
  workspace_id uuid not null,
  round_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  scope_id uuid not null,
  round_ordinal smallint not null check (round_ordinal between 1 and 2),
  query_plan_digest text not null check (query_plan_digest ~ '^[0-9a-f]{64}$'),
  query_plan jsonb not null check (jsonb_typeof(query_plan) = 'object'
    and octet_length(convert_to(query_plan::text, 'UTF8')) <= 16384),
  state text not null default 'planned' check (state in ('planned', 'completed', 'gap', 'failed', 'cancelled')),
  candidate_count integer not null default 0 check (candidate_count between 0 and 160),
  inspected_bytes bigint not null default 0 check (inspected_bytes between 0 and 262144),
  reason_category text check (reason_category is null or reason_category ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  primary key (workspace_id, round_id),
  unique (workspace_id, run_id, lane_id, stage_generation, round_ordinal),
  foreign key (workspace_id, scope_id, run_id, lane_id, stage_generation)
    references private.context_scopes(workspace_id, scope_id, run_id, lane_id, stage_generation) on delete restrict,
  check ((state = 'planned' and completed_at is null)
      or (state <> 'planned' and completed_at is not null)),
  check ((state in ('gap', 'failed', 'cancelled') and reason_category is not null)
      or state not in ('gap', 'failed', 'cancelled'))
);

create table private.context_packs (
  workspace_id uuid not null,
  pack_id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  lane_id uuid not null,
  stage_generation bigint not null check (stage_generation > 0),
  scope_id uuid not null,
  assessment_digest text not null check (assessment_digest ~ '^[0-9a-f]{64}$'),
  intake_digest text not null check (intake_digest ~ '^[0-9a-f]{64}$'),
  pack_digest text not null check (pack_digest ~ '^[0-9a-f]{64}$'),
  pack_body jsonb not null check (jsonb_typeof(pack_body) = 'object'
    and octet_length(convert_to(pack_body::text, 'UTF8')) <= 65536),
  canonical_body bytea not null check (octet_length(canonical_body) between 1 and 65536),
  disposition text not null check (disposition in ('ready', 'partial', 'blocked', 'needs_segmented_plan')),
  is_winner boolean not null default true check (is_winner),
  predecessor_pack_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, pack_id),
  unique (workspace_id, run_id, lane_id, stage_generation, pack_id),
  unique (workspace_id, run_id, lane_id, pack_id),
  unique (workspace_id, pack_id, scope_id),
  unique (workspace_id, pack_id, scope_id, run_id, lane_id, stage_generation),
  foreign key (workspace_id, scope_id, run_id, lane_id, stage_generation)
    references private.context_scopes(workspace_id, scope_id, run_id, lane_id, stage_generation) on delete restrict,
  foreign key (workspace_id, run_id, lane_id, predecessor_pack_id)
    references private.context_packs(workspace_id, run_id, lane_id, pack_id) on delete restrict,
  check (convert_from(canonical_body, 'UTF8')::jsonb = pack_body),
  check (encode(extensions.digest(canonical_body, 'sha256'), 'hex') = pack_digest)
);
create unique index context_pack_one_winner
  on private.context_packs(workspace_id, run_id, lane_id, stage_generation) where is_winner;

create table private.context_pack_objectives (
  workspace_id uuid not null,
  pack_id uuid not null,
  scope_id uuid not null,
  objective_id text not null check (length(objective_id) between 1 and 128),
  objective_state text not null check (objective_state in ('continued', 'omitted')),
  primary key (workspace_id, pack_id, objective_id),
  unique (workspace_id, pack_id, objective_id, objective_state),
  foreign key (workspace_id, pack_id, scope_id)
    references private.context_packs(workspace_id, pack_id, scope_id) on delete restrict,
  foreign key (workspace_id, scope_id, objective_id)
    references private.context_scope_objectives(workspace_id, scope_id, objective_id) on delete restrict
);

create table private.context_pack_source_refs (
  workspace_id uuid not null,
  pack_id uuid not null,
  scope_id uuid not null,
  source_ordinal smallint not null check (source_ordinal between 0 and 63),
  source_version_id uuid not null,
  representation_id uuid not null,
  representation_digest text not null check (representation_digest ~ '^[0-9a-f]{64}$'),
  source_access_epoch bigint not null check (source_access_epoch >= 0),
  primary key (workspace_id, pack_id, source_ordinal),
  unique (workspace_id, pack_id, source_version_id),
  unique (workspace_id, pack_id, source_version_id, representation_id),
  unique (workspace_id, pack_id, scope_id, source_version_id),
  foreign key (workspace_id, pack_id, scope_id)
    references private.context_packs(workspace_id, pack_id, scope_id) on delete restrict,
  foreign key (workspace_id, scope_id, source_version_id, representation_id, representation_digest, source_access_epoch)
    references private.context_scope_members(workspace_id, scope_id, source_version_id, representation_id, representation_digest, source_access_epoch) on delete restrict,
  foreign key (workspace_id, source_version_id, representation_id, representation_digest, source_access_epoch)
    references private.context_source_versions(workspace_id, source_version_id, representation_id, representation_digest, source_access_epoch) on delete restrict
);

create table private.context_pack_fragments (
  workspace_id uuid not null,
  pack_id uuid not null,
  scope_id uuid not null,
  fragment_id text not null check (length(fragment_id) between 1 and 128),
  source_version_id uuid not null,
  representation_id uuid not null,
  payload_digest text not null check (payload_digest ~ '^[0-9a-f]{64}$'),
  locator_kind text not null check (locator_kind in ('text', 'raster')),
  start_byte bigint,
  end_byte bigint,
  chunk_id uuid,
  media_id uuid,
  byte_length integer not null check (byte_length between 1 and 524288),
  trust text not null check (trust in ('task_instruction', 'source_data', 'historical_data', 'preference')),
  locator jsonb not null check (jsonb_typeof(locator) = 'object'
    and octet_length(convert_to(locator::text, 'UTF8')) <= 4096),
  primary key (workspace_id, pack_id, fragment_id),
  unique (workspace_id, pack_id, fragment_id, source_version_id),
  unique (workspace_id, pack_id, scope_id, fragment_id, source_version_id),
  foreign key (workspace_id, pack_id, scope_id)
    references private.context_packs(workspace_id, pack_id, scope_id) on delete restrict,
  foreign key (workspace_id, pack_id, scope_id, source_version_id)
    references private.context_pack_source_refs(workspace_id, pack_id, scope_id, source_version_id) on delete restrict,
  foreign key (workspace_id, pack_id, source_version_id, representation_id)
    references private.context_pack_source_refs(workspace_id, pack_id, source_version_id, representation_id) on delete restrict,
  foreign key (workspace_id, chunk_id) references private.context_chunks(workspace_id, chunk_id) on delete restrict,
  foreign key (workspace_id, media_id) references private.context_media_descriptors(workspace_id, media_id) on delete restrict,
  foreign key (workspace_id, chunk_id, source_version_id, representation_id, payload_digest, start_byte, end_byte)
    references private.context_chunks(workspace_id, chunk_id, source_version_id, representation_id, excerpt_digest, start_byte, end_byte) on delete restrict,
  foreign key (workspace_id, media_id, source_version_id, representation_id, payload_digest)
    references private.context_media_descriptors(workspace_id, media_id, source_version_id, representation_id, representation_digest) on delete restrict,
  check ((locator_kind = 'text' and start_byte is not null and end_byte is not null
      and end_byte > start_byte and end_byte - start_byte = byte_length
      and chunk_id is not null and media_id is null)
      or (locator_kind = 'raster' and start_byte is null and end_byte is null
      and media_id is not null and chunk_id is null)),
  check (locator_kind <> 'raster' or trust <> 'task_instruction')
);
create table private.context_pack_fragment_objectives (
  workspace_id uuid not null,
  pack_id uuid not null,
  scope_id uuid not null,
  fragment_id text not null,
  source_version_id uuid not null,
  objective_id text not null check (length(objective_id) between 1 and 128),
  objective_state text not null default 'continued' check (objective_state = 'continued'),
  primary key (workspace_id, pack_id, fragment_id, objective_id),
  foreign key (workspace_id, pack_id, scope_id, fragment_id, source_version_id)
    references private.context_pack_fragments(workspace_id, pack_id, scope_id, fragment_id, source_version_id) on delete restrict,
  foreign key (workspace_id, pack_id, scope_id)
    references private.context_packs(workspace_id, pack_id, scope_id) on delete restrict,
  foreign key (workspace_id, scope_id, source_version_id, objective_id)
    references private.context_scope_member_objectives(workspace_id, scope_id, source_version_id, objective_id) on delete restrict,
  foreign key (workspace_id, pack_id, objective_id, objective_state)
    references private.context_pack_objectives(workspace_id, pack_id, objective_id, objective_state) on delete restrict
);

create table private.context_pack_coverage (
  workspace_id uuid not null,
  pack_id uuid not null,
  requirement_id text not null check (length(requirement_id) between 1 and 128),
  objective_id text not null check (length(objective_id) between 1 and 128),
  mandatory boolean not null,
  state text not null check (state in ('present', 'missing', 'stale', 'conflict', 'revoked', 'unverified', 'overflow')),
  reason_codes text[] not null default '{}',
  primary key (workspace_id, pack_id, requirement_id),
  unique (workspace_id, pack_id, requirement_id, objective_id),
  foreign key (workspace_id, pack_id) references private.context_packs(workspace_id, pack_id) on delete restrict,
  foreign key (workspace_id, pack_id, objective_id)
    references private.context_pack_objectives(workspace_id, pack_id, objective_id) on delete restrict,
  check (cardinality(reason_codes) <= 16 and array_position(reason_codes, null) is null)
);

create table private.context_pack_fragment_requirements (
  workspace_id uuid not null,
  pack_id uuid not null,
  fragment_id text not null,
  requirement_id text not null,
  objective_id text not null,
  primary key (workspace_id, pack_id, fragment_id, requirement_id),
  foreign key (workspace_id, pack_id, fragment_id, objective_id)
    references private.context_pack_fragment_objectives(workspace_id, pack_id, fragment_id, objective_id) on delete restrict,
  foreign key (workspace_id, pack_id, requirement_id, objective_id)
    references private.context_pack_coverage(workspace_id, pack_id, requirement_id, objective_id) on delete restrict
);

create table private.context_citations (
  workspace_id uuid not null,
  citation_id text not null check (length(citation_id) between 1 and 128),
  pack_id uuid not null,
  source_version_id uuid not null,
  fragment_id text,
  display_locator jsonb not null check (jsonb_typeof(display_locator) = 'object'
    and octet_length(convert_to(display_locator::text, 'UTF8')) <= 2048),
  citation_digest text not null check (citation_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, citation_id),
  unique (workspace_id, pack_id, citation_id),
  foreign key (workspace_id, pack_id, source_version_id)
    references private.context_pack_source_refs(workspace_id, pack_id, source_version_id) on delete restrict,
  foreign key (workspace_id, pack_id, fragment_id, source_version_id)
    references private.context_pack_fragments(workspace_id, pack_id, fragment_id, source_version_id) on delete restrict
);
create unique index context_citation_per_pack_fragment
  on private.context_citations(workspace_id, pack_id, fragment_id) where fragment_id is not null;

create table private.context_scope_revocations (
  workspace_id uuid not null,
  scope_id uuid not null,
  revocation_epoch bigint not null check (revocation_epoch > 0),
  reason_category text not null check (reason_category ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  actor_id uuid references auth.users(id) on delete restrict,
  revoked_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, scope_id, revocation_epoch),
  foreign key (workspace_id, scope_id) references private.context_scopes(workspace_id, scope_id) on delete restrict
);

create index context_packs_run_generation on private.context_packs(workspace_id, run_id, lane_id, stage_generation, created_at);
create index context_citations_pack on private.context_citations(workspace_id, pack_id, citation_id);
create index context_rounds_stage on private.context_rounds(workspace_id, run_id, lane_id, stage_generation, round_ordinal);

create function private.require_context_coverage_witness()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.state = 'present' and not exists (
    select 1 from private.context_pack_fragment_requirements f
     where f.workspace_id = new.workspace_id and f.pack_id = new.pack_id
       and f.requirement_id = new.requirement_id and f.objective_id = new.objective_id
  ) then
    raise exception 'CONTEXT_COVERAGE_WITNESS_REQUIRED' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create function private.validate_context_pack_predecessor()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.predecessor_pack_id is not null and not exists (
    select 1 from private.context_packs p
     where p.workspace_id = new.workspace_id and p.run_id = new.run_id
       and p.lane_id = new.lane_id and p.pack_id = new.predecessor_pack_id
       and p.stage_generation < new.stage_generation
  ) then
    raise exception 'CONTEXT_PACK_PREDECESSOR_INVALID' using errcode = 'P0001';
  end if;
  return new;
end
$$;

create function private.reject_context_pack_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode = 'P0001';
end
$$;
create function private.validate_context_scope_member_purpose()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from private.context_source_grant_events e
    join private.context_source_grants g on g.workspace_id = e.workspace_id and g.grant_id = e.grant_id
    where e.workspace_id = new.workspace_id and e.source_version_id = new.source_version_id
      and e.grant_id = new.grant_id and e.grant_epoch = new.grant_epoch
      and e.principal_id = new.principal_id and new.purpose = any(e.allowed_purposes)
      and e.active and (e.expires_at is null or e.expires_at > statement_timestamp())
      and g.grant_epoch = new.grant_epoch and g.active
      and (g.expires_at is null or g.expires_at > statement_timestamp())
  ) then
    raise exception 'CONTEXT_SOURCE_GRANT_UNAVAILABLE' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger context_scopes_append_only before update or delete on private.context_scopes
  for each row execute function private.reject_context_pack_change();
create trigger context_scope_members_append_only before update or delete on private.context_scope_members
  for each row execute function private.reject_context_pack_change();
create trigger context_scope_member_purposes_append_only before update or delete on private.context_scope_member_purposes
  for each row execute function private.reject_context_pack_change();
create trigger context_scope_member_purpose_authorized before insert on private.context_scope_member_purposes
  for each row execute function private.validate_context_scope_member_purpose();
create trigger context_scope_member_objectives_append_only before update or delete on private.context_scope_member_objectives
  for each row execute function private.reject_context_pack_change();
create trigger context_packs_append_only before update or delete on private.context_packs
  for each row execute function private.reject_context_pack_change();
create trigger context_pack_predecessor_guard before insert on private.context_packs
  for each row execute function private.validate_context_pack_predecessor();
create trigger context_pack_objectives_append_only before update or delete on private.context_pack_objectives
  for each row execute function private.reject_context_pack_change();
create trigger context_pack_source_refs_append_only before update or delete on private.context_pack_source_refs
  for each row execute function private.reject_context_pack_change();
create trigger context_pack_fragments_append_only before update or delete on private.context_pack_fragments
  for each row execute function private.reject_context_pack_change();
create trigger context_pack_fragment_objectives_append_only before update or delete on private.context_pack_fragment_objectives
  for each row execute function private.reject_context_pack_change();
create trigger context_pack_fragment_requirements_append_only before update or delete on private.context_pack_fragment_requirements
  for each row execute function private.reject_context_pack_change();
create trigger context_pack_coverage_append_only before update or delete on private.context_pack_coverage
  for each row execute function private.reject_context_pack_change();
create constraint trigger context_pack_coverage_witness
  after insert on private.context_pack_coverage deferrable initially deferred
  for each row execute function private.require_context_coverage_witness();
create trigger context_citations_append_only before update or delete on private.context_citations
  for each row execute function private.reject_context_pack_change();
create trigger context_scope_revocations_append_only before update or delete on private.context_scope_revocations
  for each row execute function private.reject_context_pack_change();

alter table private.context_scopes enable row level security;
alter table private.context_scope_members enable row level security;
alter table private.context_scope_member_purposes enable row level security;
alter table private.context_scope_objectives enable row level security;
alter table private.context_scope_member_objectives enable row level security;
alter table private.context_rounds enable row level security;
alter table private.context_packs enable row level security;
alter table private.context_pack_objectives enable row level security;
alter table private.context_pack_source_refs enable row level security;
alter table private.context_pack_fragments enable row level security;
alter table private.context_pack_fragment_objectives enable row level security;
alter table private.context_pack_fragment_requirements enable row level security;
alter table private.context_pack_coverage enable row level security;
alter table private.context_citations enable row level security;
alter table private.context_scope_revocations enable row level security;
revoke all on private.context_scopes, private.context_scope_members, private.context_scope_member_purposes,
  private.context_scope_objectives, private.context_scope_member_objectives, private.context_rounds, private.context_packs,
  private.context_pack_objectives, private.context_pack_source_refs, private.context_pack_fragments,
  private.context_pack_fragment_objectives, private.context_pack_fragment_requirements,
  private.context_pack_coverage, private.context_citations,
  private.context_scope_revocations from public, anon, authenticated, noitra_web, noitra_worker;
revoke all on function private.reject_context_pack_change() from public, anon, authenticated;
revoke all on function private.require_context_coverage_witness() from public, anon, authenticated;
revoke all on function private.validate_context_scope_member_purpose() from public, anon, authenticated;
revoke all on function private.validate_context_pack_predecessor() from public, anon, authenticated;
grant select, insert, update on private.context_rounds to noitra_rpc_owner;
grant select, insert on private.context_scopes, private.context_scope_members,
  private.context_scope_member_purposes, private.context_scope_objectives, private.context_scope_member_objectives,
  private.context_packs, private.context_pack_objectives, private.context_pack_source_refs,
  private.context_pack_fragments, private.context_pack_fragment_objectives, private.context_pack_fragment_requirements,
  private.context_pack_coverage, private.context_citations, private.context_scope_revocations
  to noitra_rpc_owner;
grant select on private.context_source_versions, private.context_source_grants,
  private.context_index_revisions, private.context_chunks, private.context_media_descriptors,
  private.context_turn_versions, private.memory_entries, private.memory_versions,
  private.memory_consent to noitra_rpc_owner;
