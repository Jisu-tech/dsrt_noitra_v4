-- N4-02 policy-backed quotas, durable processing/deletion queues and attachment creation.
begin;

create table private.intake_policy_limits (
  policy_revision text primary key references public.policy_revisions(revision) on delete restrict,
  max_file_bytes bigint not null check (max_file_bytes between 1 and 8388608),
  max_attachments_per_task smallint not null check (max_attachments_per_task between 1 and 4),
  max_combined_original_bytes bigint not null check (max_combined_original_bytes between 1 and 25165824),
  max_active_uploads_per_principal smallint not null check (max_active_uploads_per_principal between 1 and 100),
  max_inflight_bytes_per_principal bigint not null check (max_inflight_bytes_per_principal between 1 and 1073741824),
  max_active_uploads_per_workspace smallint not null check (max_active_uploads_per_workspace between 1 and 1000),
  max_inflight_bytes_per_workspace bigint not null check (max_inflight_bytes_per_workspace between 1 and 1099511627776),
  max_stored_bytes_per_principal bigint not null check (max_stored_bytes_per_principal between 1 and 1099511627776),
  max_stored_bytes_per_workspace bigint not null check (max_stored_bytes_per_workspace between 1 and 1099511627776),
  max_create_requests_per_minute integer not null check (max_create_requests_per_minute between 1 and 1000),
  create_ttl_seconds integer not null check (create_ttl_seconds between 60 and 900),
  receiving_lease_seconds integer not null check (receiving_lease_seconds between 10 and 300),
  created_at timestamptz not null default clock_timestamp()
);

create table private.intake_quota_counters (
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  scope_kind text not null check (scope_kind in ('principal','workspace')),
  scope_id uuid not null,
  limits_revision text not null references private.intake_policy_limits(policy_revision) on delete restrict,
  active_uploads integer not null default 0 check (active_uploads >= 0),
  in_flight_bytes bigint not null default 0 check (in_flight_bytes >= 0),
  reserved_stored_bytes bigint not null default 0 check (reserved_stored_bytes >= 0),
  stored_bytes bigint not null default 0 check (stored_bytes >= 0),
  max_stored_bytes bigint not null check (max_stored_bytes > 0),
  revision bigint not null default 1 check (revision > 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,scope_kind,scope_id,limits_revision),
  check ((scope_kind='workspace' and scope_id=workspace_id) or scope_kind='principal')
);
create index intake_quota_counters_scope on private.intake_quota_counters(workspace_id,scope_kind,scope_id);

create table private.intake_quota_reservations (
  workspace_id uuid not null,
  attachment_id uuid not null,
  owner_id uuid not null,
  expected_bytes bigint not null check (expected_bytes > 0),
  state text not null check (state in ('held','stored','released')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,attachment_id),
  foreign key (workspace_id,attachment_id,owner_id)
    references private.attachments(workspace_id,id,owner_id) on delete restrict
);

create table private.intake_create_requests (
  workspace_id uuid not null,
  owner_id uuid not null,
  idempotency_digest text not null check (idempotency_digest ~ '^[0-9a-f]{64}$'),
  request_digest text not null check (request_digest ~ '^[0-9a-f]{64}$'),
  attachment_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,owner_id,idempotency_digest),
  foreign key (workspace_id,attachment_id,owner_id)
    references private.attachments(workspace_id,id,owner_id) on delete restrict
);

create table private.intake_create_rate_buckets (
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  owner_id uuid not null,
  window_start timestamptz not null,
  request_count integer not null check (request_count > 0),
  primary key (workspace_id,owner_id),
  foreign key (workspace_id,owner_id) references public.memberships(workspace_id,user_id) on delete restrict
);

create table private.intake_jobs (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  attachment_id uuid not null,
  upload_attempt_id uuid not null,
  version_id uuid not null,
  kind text not null check (kind in ('scan','normalize')),
  state text not null default 'ready' check (state in ('ready','leased','completed','failed','cancelled')),
  ready_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  lease_fence bigint not null default 0 check (lease_fence >= 0),
  attempts smallint not null default 0 check (attempts between 0 and 2),
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  primary key (workspace_id,id),
  unique (workspace_id,version_id,kind),
  foreign key (workspace_id,attachment_id,upload_attempt_id,version_id)
    references private.upload_attempts(workspace_id,attachment_id,id,reserved_version_id) on delete restrict,
  foreign key (workspace_id,attachment_id,version_id)
    references private.artifact_versions(workspace_id,attachment_id,version_id) on delete restrict,
  check ((state='leased' and lease_owner is not null and lease_until is not null and completed_at is null)
      or (state='ready' and lease_owner is null and lease_until is null and completed_at is null)
      or (state in ('completed','failed','cancelled') and lease_owner is null and lease_until is null and completed_at is not null))
);
create index intake_jobs_ready on private.intake_jobs(ready_at,created_at,workspace_id,id) where state='ready';
create index intake_jobs_expired_lease on private.intake_jobs(lease_until,created_at,workspace_id,id) where state='leased';

create table private.intake_job_events (
  workspace_id uuid not null,
  event_id uuid not null default gen_random_uuid(),
  job_id uuid not null,
  attachment_id uuid not null,
  event_type text not null check (event_type in ('queued','claimed','retry_scheduled','completed','failed','cancelled')),
  lease_fence bigint not null check (lease_fence >= 0),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,event_id),
  foreign key (workspace_id,job_id) references private.intake_jobs(workspace_id,id) on delete restrict,
  foreign key (workspace_id,attachment_id) references private.attachments(workspace_id,id) on delete restrict
);
create index intake_job_events_by_job on private.intake_job_events(workspace_id,job_id,created_at,event_id);

create table private.intake_storage_deletions (
  workspace_id uuid not null,
  id uuid not null default gen_random_uuid(),
  attachment_id uuid not null,
  storage_bucket text not null check (storage_bucket in ('noitra-input-originals','noitra-input-derived')),
  object_key text not null check (length(object_key) between 1 and 512),
  reason text not null check (reason in ('failed_upload','revoked_attachment','expired_attachment','orphaned_object')),
  state text not null default 'ready' check (state in ('ready','leased','completed')),
  ready_at timestamptz not null default clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  lease_fence bigint not null default 0 check (lease_fence >= 0),
  attempts integer not null default 0 check (attempts >= 0),
  last_failure_code text check (last_failure_code is null or last_failure_code ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  primary key (workspace_id,id),
  unique (storage_bucket,object_key),
  foreign key (workspace_id,attachment_id) references private.attachments(workspace_id,id) on delete restrict,
  check ((state='leased' and lease_owner is not null and lease_until is not null and completed_at is null)
      or (state='ready' and lease_owner is null and lease_until is null and completed_at is null)
      or (state='completed' and lease_owner is null and lease_until is null and completed_at is not null)),
  check (object_key like (workspace_id::text||'/'||attachment_id::text||'/%'))
);
create index intake_storage_deletions_ready on private.intake_storage_deletions(ready_at,workspace_id,id) where state='ready';
create index intake_storage_deletions_expired on private.intake_storage_deletions(lease_until,workspace_id,id) where state='leased';

create function private.reject_intake_event_change()
returns trigger language plpgsql set search_path='' as $$
begin
  raise exception 'APPEND_ONLY_RECORD' using errcode='P0001';
end
$$;
create trigger intake_job_events_append_only before update or delete on private.intake_job_events
  for each row execute function private.reject_intake_event_change();
create trigger intake_policy_limits_immutable before update or delete on private.intake_policy_limits
  for each row execute function private.reject_intake_event_change();
revoke all on function private.reject_intake_event_change() from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.reject_intake_event_change() owner to noitra_rpc_owner;

create function private.record_intake_job_queued()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  insert into private.intake_job_events(workspace_id,job_id,attachment_id,event_type,lease_fence)
  values(new.workspace_id,new.id,new.attachment_id,'queued',new.lease_fence);
  return new;
end
$$;
create trigger intake_job_queued_event after insert on private.intake_jobs
  for each row execute function private.record_intake_job_queued();
revoke all on function private.record_intake_job_queued() from public,anon,authenticated,noitra_web,noitra_worker;
alter function private.record_intake_job_queued() owner to noitra_rpc_owner;

create function private.create_intake_attachment(
  p_actor uuid,p_workspace uuid,p_idempotency_key text,p_request_digest text,
  p_declared_format text,p_display_name text,p_declared_bytes bigint,p_policy_revision text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_role text;
  v_limits private.intake_policy_limits%rowtype;
  v_attachment private.attachments%rowtype;
  v_existing private.intake_create_requests%rowtype;
  v_counter private.intake_quota_counters%rowtype;
  v_key_digest text;
  v_now timestamptz;
  v_expires timestamptz;
  v_window timestamptz;
  v_counter_count integer := 0;
begin
  if p_actor is null or p_workspace is null or p_policy_revision is null
     or p_idempotency_key is null or octet_length(p_idempotency_key) not between 8 and 180
     or p_idempotency_key ~ '[[:cntrl:]]'
     or p_request_digest is null or p_request_digest !~ '^[0-9a-f]{64}$'
     or p_declared_format is null or p_display_name is null or p_declared_bytes is null then
    raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;
  v_key_digest:=encode(extensions.digest(convert_to(p_idempotency_key,'UTF8'),'sha256'),'hex');
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_workspace::text||':'||p_actor::text||':'||v_key_digest,0));
  perform 1 from public.workspaces w where w.id=p_workspace and w.state='active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
  if v_role='viewer' then raise exception 'MODE_FORBIDDEN' using errcode='P0001'; end if;

  select l.* into v_limits from private.intake_policy_limits l
   join public.policy_revisions p on p.revision=l.policy_revision and p.state='approved'
   where l.policy_revision=p_policy_revision for share of l;
  if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
  if p_declared_format not in (
      'text/plain','text/markdown','application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/png','image/jpeg','audio/wav','audio/webm','audio/mp4')
     or p_declared_bytes<1 or p_declared_bytes>v_limits.max_file_bytes
     or octet_length(p_display_name) not between 1 and 180
     or p_display_name ~ '[[:cntrl:]]'
     or position('/' in p_display_name)>0 or position(chr(92) in p_display_name)>0 then
    raise exception 'ATTACHMENT_LIMIT' using errcode='P0001';
  end if;
  select r.* into v_existing from private.intake_create_requests r
   where r.workspace_id=p_workspace and r.owner_id=p_actor and r.idempotency_digest=v_key_digest for update;
  if found then
    if v_existing.request_digest<>p_request_digest then raise exception 'IDEMPOTENCY_CONFLICT' using errcode='P0001'; end if;
    select a.* into v_attachment from private.attachments a
     where a.workspace_id=p_workspace and a.id=v_existing.attachment_id and a.owner_id=p_actor;
    if not found then raise exception 'INTAKE_STATE_INCONSISTENT' using errcode='P0001'; end if;
    return jsonb_build_object('schemaVersion',1,'attachmentId',v_attachment.id,'state',v_attachment.state,
      'declaredBytes',v_attachment.declared_bytes,'expiresAt',v_attachment.expires_at);
  end if;

  v_window:=date_trunc('minute',statement_timestamp());
  insert into private.intake_create_rate_buckets(workspace_id,owner_id,window_start,request_count)
  values(p_workspace,p_actor,v_window,1)
  on conflict(workspace_id,owner_id) do update
    set window_start=case when private.intake_create_rate_buckets.window_start<>v_window then v_window
                          else private.intake_create_rate_buckets.window_start end,
        request_count=case when private.intake_create_rate_buckets.window_start<>v_window then 1
                           else private.intake_create_rate_buckets.request_count+1 end
  where private.intake_create_rate_buckets.window_start<>v_window
     or private.intake_create_rate_buckets.request_count<v_limits.max_create_requests_per_minute;
  if not found then raise exception 'RATE_LIMITED' using errcode='P0001'; end if;

  insert into private.intake_quota_counters(
    workspace_id,scope_kind,scope_id,limits_revision,max_stored_bytes
  ) values
    (p_workspace,'principal',p_actor,p_policy_revision,v_limits.max_stored_bytes_per_principal),
    (p_workspace,'workspace',p_workspace,p_policy_revision,v_limits.max_stored_bytes_per_workspace)
  on conflict (workspace_id,scope_kind,scope_id,limits_revision) do nothing;
  for v_counter in
    select c.* from private.intake_quota_counters c
     where c.workspace_id=p_workspace and c.limits_revision=p_policy_revision
       and ((c.scope_kind='principal' and c.scope_id=p_actor)
         or (c.scope_kind='workspace' and c.scope_id=p_workspace))
     order by c.scope_kind,c.scope_id for update
  loop
    v_counter_count:=v_counter_count+1;
    if v_counter.max_stored_bytes <> (
       case when v_counter.scope_kind='principal'
         then v_limits.max_stored_bytes_per_principal else v_limits.max_stored_bytes_per_workspace end
    ) then
      raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001';
    end if;
    if (v_counter.scope_kind='principal'
        and (v_counter.active_uploads>=v_limits.max_active_uploads_per_principal
          or v_counter.in_flight_bytes+p_declared_bytes>v_limits.max_inflight_bytes_per_principal))
       or (v_counter.scope_kind='workspace'
        and (v_counter.active_uploads>=v_limits.max_active_uploads_per_workspace
          or v_counter.in_flight_bytes+p_declared_bytes>v_limits.max_inflight_bytes_per_workspace))
       or v_counter.stored_bytes+v_counter.reserved_stored_bytes+p_declared_bytes>v_counter.max_stored_bytes then
      raise exception 'QUOTA_EXCEEDED' using errcode='P0001';
    end if;
  end loop;
  if v_counter_count<>2 then raise exception 'INTAKE_QUOTA_STATE_STALE' using errcode='P0001'; end if;
  update private.intake_quota_counters c set active_uploads=active_uploads+1,
    in_flight_bytes=in_flight_bytes+p_declared_bytes,
    reserved_stored_bytes=reserved_stored_bytes+p_declared_bytes,
    revision=revision+1,updated_at=clock_timestamp()
   where c.workspace_id=p_workspace and c.limits_revision=p_policy_revision
     and ((c.scope_kind='principal' and c.scope_id=p_actor)
       or (c.scope_kind='workspace' and c.scope_id=p_workspace));

  v_now:=clock_timestamp();
  v_expires:=v_now+make_interval(secs=>v_limits.create_ttl_seconds);
  insert into private.attachments(workspace_id,owner_id,declared_format,display_name,declared_bytes,
    state,intake_policy_revision,created_at,expires_at)
  values(p_workspace,p_actor,p_declared_format,p_display_name,p_declared_bytes,
    'created',p_policy_revision,v_now,v_expires)
  returning * into v_attachment;
  insert into private.intake_quota_reservations(workspace_id,attachment_id,owner_id,expected_bytes,state)
  values(p_workspace,v_attachment.id,p_actor,p_declared_bytes,'held');
  insert into private.intake_create_requests(workspace_id,owner_id,idempotency_digest,request_digest,attachment_id)
  values(p_workspace,p_actor,v_key_digest,p_request_digest,v_attachment.id);
  return jsonb_build_object('schemaVersion',1,'attachmentId',v_attachment.id,'state',v_attachment.state,
    'declaredBytes',v_attachment.declared_bytes,'expiresAt',v_attachment.expires_at);
end
$$;

alter table private.intake_policy_limits enable row level security;
alter table private.intake_quota_counters enable row level security;
alter table private.intake_quota_reservations enable row level security;
alter table private.intake_create_requests enable row level security;
alter table private.intake_create_rate_buckets enable row level security;
alter table private.intake_jobs enable row level security;
alter table private.intake_job_events enable row level security;
alter table private.intake_storage_deletions enable row level security;
revoke all on private.intake_policy_limits,private.intake_quota_counters,private.intake_quota_reservations,
  private.intake_create_requests,private.intake_create_rate_buckets,private.intake_jobs,
  private.intake_job_events,private.intake_storage_deletions
  from public,anon,authenticated,noitra_web,noitra_worker;
grant select on private.intake_policy_limits to noitra_rpc_owner;
grant select,insert,update on private.intake_quota_counters to noitra_rpc_owner;
grant select,insert,update on private.intake_quota_reservations to noitra_rpc_owner;
grant select,insert on private.intake_create_requests to noitra_rpc_owner;
grant select,insert,update on private.intake_create_rate_buckets to noitra_rpc_owner;
grant select,insert,update on private.intake_jobs to noitra_rpc_owner;
grant select,insert on private.intake_job_events,private.intake_storage_deletions to noitra_rpc_owner;
grant update on private.intake_storage_deletions to noitra_rpc_owner;

revoke all on function private.create_intake_attachment(uuid,uuid,text,text,text,text,bigint,text)
  from public,anon,authenticated,noitra_worker;
grant execute on function private.create_intake_attachment(uuid,uuid,text,text,text,text,bigint,text) to noitra_web;
alter function private.create_intake_attachment(uuid,uuid,text,text,text,text,bigint,text) owner to noitra_rpc_owner;

commit;
