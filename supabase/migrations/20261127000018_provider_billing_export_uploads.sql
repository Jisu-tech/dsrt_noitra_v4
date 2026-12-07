-- Preserve owner-submitted provider billing exports as private, review-only evidence.
-- Upload metadata is not a provider-authenticated billing fact and never settles money.
begin;

-- PostgreSQL requires REFERENCES on referenced columns when DDL runs as the
-- restricted RPC owner. Grant only during DDL, then revoke.
grant references (id) on public.workspaces to noitra_rpc_owner;
set local role noitra_rpc_owner;

create table private.provider_billing_export_uploads (
  upload_id uuid primary key,
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  uploaded_by uuid not null,
  provider text not null check (provider in ('openai','anthropic')),
  billing_account_ref text not null check (length(billing_account_ref) between 1 and 256
    and billing_account_ref !~ '[[:cntrl:]]'),
  export_kind text not null check (export_kind in ('openai_cost_csv','anthropic_platform_cost_csv','anthropic_enterprise_analytics_csv')),
  period_start timestamptz not null,
  period_end timestamptz not null,
  selection jsonb not null check (jsonb_typeof(selection)='object' and octet_length(selection::text)<=8192),
  original_filename text not null check (length(original_filename) between 5 and 255
    and original_filename ~* '\.csv$' and original_filename !~ '[[:cntrl:]/\\]'),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  source_byte_length integer not null check (source_byte_length between 1 and 8388608),
  state text not null default 'prepared' check (state in ('prepared','review_required')),
  source_bucket text check (source_bucket is null or source_bucket='noitra-billing-source'),
  source_object_key text check (source_object_key is null or source_object_key ~
    '^exports/(openai|anthropic)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  stored_at timestamptz,
  check (period_start < period_end and period_end-period_start <= interval '366 days'),
  check ((provider='openai' and export_kind='openai_cost_csv')
      or (provider='anthropic' and export_kind in ('anthropic_platform_cost_csv','anthropic_enterprise_analytics_csv'))),
  check ((state='prepared' and source_bucket is null and source_object_key is null and stored_at is null)
      or (state='review_required' and source_bucket='noitra-billing-source' and source_object_key is not null and stored_at is not null)),
  unique (workspace_id, upload_id)
);

create table private.provider_billing_export_upload_events (
  event_id uuid primary key default gen_random_uuid(),
  upload_id uuid not null references private.provider_billing_export_uploads(upload_id) on delete restrict,
  workspace_id uuid not null,
  actor_id uuid,
  event_type text not null check (event_type in ('prepared','stored_review_required')),
  occurred_at timestamptz not null default clock_timestamp(),
  check ((event_type='prepared' and actor_id is not null) or (event_type='stored_review_required' and actor_id is null))
);

create index provider_billing_export_upload_scope on private.provider_billing_export_uploads
  (workspace_id,created_at desc,upload_id desc);
create trigger provider_billing_export_upload_events_append_only
  before update or delete on private.provider_billing_export_upload_events
  for each row execute function private.reject_append_only_change();

alter table private.provider_billing_export_uploads enable row level security;
alter table private.provider_billing_export_upload_events enable row level security;
revoke all on private.provider_billing_export_uploads,private.provider_billing_export_upload_events
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert,update on private.provider_billing_export_uploads to noitra_rpc_owner;
grant select,insert on private.provider_billing_export_upload_events to noitra_rpc_owner;

create function private.provider_billing_export_upload_receipt_v1(
  p_upload private.provider_billing_export_uploads,p_replayed boolean
) returns jsonb language sql immutable security invoker set search_path = '' as $$
  select jsonb_build_object('schemaVersion',1,'uploadId',p_upload.upload_id,'state',p_upload.state,
    'provider',p_upload.provider,'billingAccountRef',p_upload.billing_account_ref,
    'exportKind',p_upload.export_kind,
    'periodStartUtc',to_char(p_upload.period_start at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'periodEndUtc',to_char(p_upload.period_end at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'fileName',p_upload.original_filename,
    'sha256',p_upload.source_sha256,'byteLength',p_upload.source_byte_length,
    'reviewRequired',true,
    'storedAtUtc',to_char(p_upload.stored_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'replayed',p_replayed)
$$;

create function private.begin_provider_billing_export_upload_v1(
  p_actor_id uuid,p_workspace_id uuid,p_request jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_provider text;
  v_account text;
  v_kind text;
  v_start timestamptz;
  v_end timestamptz;
  v_selection jsonb;
  v_filename text;
  v_digest text;
  v_length integer;
  v_existing private.provider_billing_export_uploads%rowtype;
  v_inserted integer;
begin
  if p_actor_id is null or p_workspace_id is null or jsonb_typeof(p_request) is distinct from 'object'
     or p_request - array['schemaVersion','uploadId','provider','billingAccountRef','exportKind',
       'periodStartUtc','periodEndUtc','selection','fileName','sha256','byteLength']::text[] <> '{}'::jsonb
     or p_request ?& array['schemaVersion','uploadId','provider','billingAccountRef','exportKind',
       'periodStartUtc','periodEndUtc','selection','fileName','sha256','byteLength'] is not true
     or jsonb_typeof(p_request->'schemaVersion') is distinct from 'number'
     or jsonb_typeof(p_request->'uploadId') is distinct from 'string'
     or jsonb_typeof(p_request->'provider') is distinct from 'string'
     or jsonb_typeof(p_request->'billingAccountRef') is distinct from 'string'
     or jsonb_typeof(p_request->'exportKind') is distinct from 'string'
     or jsonb_typeof(p_request->'periodStartUtc') is distinct from 'string'
     or jsonb_typeof(p_request->'periodEndUtc') is distinct from 'string'
     or jsonb_typeof(p_request->'fileName') is distinct from 'string'
     or jsonb_typeof(p_request->'sha256') is distinct from 'string'
     or jsonb_typeof(p_request->'byteLength') is distinct from 'number'
     or p_request->>'schemaVersion' is distinct from '1'
     or p_request->>'uploadId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_request->>'provider' not in ('openai','anthropic')
     or p_request->>'billingAccountRef' is null or length(p_request->>'billingAccountRef') not between 1 and 256
     or p_request->>'billingAccountRef' ~ '[[:cntrl:]]'
     or p_request->>'exportKind' not in ('openai_cost_csv','anthropic_platform_cost_csv','anthropic_enterprise_analytics_csv')
     or p_request->>'periodStartUtc' is null or p_request->>'periodEndUtc' is null
     or jsonb_typeof(p_request->'selection') is distinct from 'object'
     or octet_length((p_request->'selection')::text)>8192
     or p_request->>'fileName' is null or length(p_request->>'fileName') not between 5 and 255
     or p_request->>'fileName' !~* '\.csv$' or p_request->>'fileName' ~ '[[:cntrl:]/\\]'
     or p_request->>'sha256' is null or p_request->>'sha256' !~ '^[0-9a-f]{64}$'
     or p_request->>'byteLength' !~ '^[1-9][0-9]{0,7}$'
     or (p_request->>'byteLength')::integer>8388608 then
    raise exception 'INVALID_PROVIDER_BILLING_EXPORT_UPLOAD' using errcode = '22023';
  end if;
  v_id := (p_request->>'uploadId')::uuid;
  v_provider := p_request->>'provider';
  v_account := p_request->>'billingAccountRef';
  v_kind := p_request->>'exportKind';
  v_start := (p_request->>'periodStartUtc')::timestamptz;
  v_end := (p_request->>'periodEndUtc')::timestamptz;
  v_selection := p_request->'selection';
  v_filename := p_request->>'fileName';
  v_digest := p_request->>'sha256';
  v_length := (p_request->>'byteLength')::integer;
  if v_end<=v_start or v_end-v_start>interval '366 days'
     or (v_provider='openai' and v_kind<>'openai_cost_csv')
     or (v_provider='anthropic' and v_kind not in ('anthropic_platform_cost_csv','anthropic_enterprise_analytics_csv')) then
    raise exception 'PROVIDER_BILLING_EXPORT_SCOPE_INVALID' using errcode = '22023';
  end if;
  if not exists(select 1 from public.workspaces w join public.memberships m on m.workspace_id=w.id
    where w.id=p_workspace_id and w.state='active' and m.user_id=p_actor_id and m.role='owner' and m.state='active') then
    raise exception 'PROVIDER_BILLING_EXPORT_FORBIDDEN' using errcode = '42501';
  end if;
  insert into private.provider_billing_export_uploads(upload_id,workspace_id,uploaded_by,provider,billing_account_ref,
    export_kind,period_start,period_end,selection,original_filename,source_sha256,source_byte_length)
  values(v_id,p_workspace_id,p_actor_id,v_provider,v_account,v_kind,v_start,v_end,v_selection,v_filename,v_digest,v_length)
  on conflict(upload_id) do nothing;
  get diagnostics v_inserted = row_count;
  select * into v_existing from private.provider_billing_export_uploads u
    where u.upload_id=v_id and u.workspace_id=p_workspace_id for update;
  if not found or v_existing.uploaded_by<>p_actor_id or v_existing.provider<>v_provider
     or v_existing.billing_account_ref<>v_account or v_existing.export_kind<>v_kind
     or v_existing.period_start<>v_start or v_existing.period_end<>v_end
     or v_existing.selection<>v_selection or v_existing.original_filename<>v_filename
     or v_existing.source_sha256<>v_digest or v_existing.source_byte_length<>v_length then
    raise exception 'PROVIDER_BILLING_EXPORT_IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;
  if v_inserted=1 then
    insert into private.provider_billing_export_upload_events(upload_id,workspace_id,actor_id,event_type)
      values(v_id,p_workspace_id,p_actor_id,'prepared');
  end if;
  return private.provider_billing_export_upload_receipt_v1(v_existing,v_inserted=0);
end
$$;

create function private.commit_provider_billing_export_upload_v1(
  p_worker_id uuid,p_actor_id uuid,p_workspace_id uuid,p_upload_id uuid,
  p_source_object_key text,p_sha256 text,p_byte_length integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_upload private.provider_billing_export_uploads%rowtype;
begin
  if p_worker_id is null or p_actor_id is null or p_workspace_id is null or p_upload_id is null
     or p_sha256 !~ '^[0-9a-f]{64}$'
     or p_byte_length not between 1 and 8388608
     or p_source_object_key !~ ('^exports/(openai|anthropic)/'||p_upload_id::text||'/'||p_sha256||'$') then
    raise exception 'INVALID_PROVIDER_BILLING_EXPORT_STORAGE_RECEIPT' using errcode = '22023';
  end if;
  select * into v_upload from private.provider_billing_export_uploads u
    where u.upload_id=p_upload_id and u.workspace_id=p_workspace_id for update;
  if not found then raise exception 'PROVIDER_BILLING_EXPORT_NOT_FOUND' using errcode = 'P0002'; end if;
  if not exists(select 1 from public.workspaces w join public.memberships m on m.workspace_id=w.id
    where w.id=p_workspace_id and w.state='active' and m.user_id=p_actor_id
      and m.role='owner' and m.state='active') then
    raise exception 'PROVIDER_BILLING_EXPORT_FORBIDDEN' using errcode = '42501';
  end if;
  if v_upload.source_sha256<>p_sha256 or v_upload.source_byte_length<>p_byte_length
     or split_part(p_source_object_key,'/',2)<>v_upload.provider then
    raise exception 'PROVIDER_BILLING_EXPORT_STORAGE_SCOPE_MISMATCH' using errcode = '23514';
  end if;
  if v_upload.state='review_required' then
    if v_upload.source_object_key<>p_source_object_key then
      raise exception 'PROVIDER_BILLING_EXPORT_STORAGE_CONFLICT' using errcode = '23505';
    end if;
    return private.provider_billing_export_upload_receipt_v1(v_upload,true);
  end if;
  update private.provider_billing_export_uploads set state='review_required',source_bucket='noitra-billing-source',
    source_object_key=p_source_object_key,stored_at=clock_timestamp() where upload_id=p_upload_id returning * into v_upload;
  insert into private.provider_billing_export_upload_events(upload_id,workspace_id,event_type)
    values(p_upload_id,v_upload.workspace_id,'stored_review_required');
  return private.provider_billing_export_upload_receipt_v1(v_upload,false);
end
$$;

create function private.read_provider_billing_export_upload_for_owner_v1(
  p_actor_id uuid,p_workspace_id uuid,p_upload_id uuid
) returns jsonb language sql stable security definer set search_path = '' as $$
  select private.provider_billing_export_upload_receipt_v1(u,false)
  from private.provider_billing_export_uploads u
  join public.memberships m on m.workspace_id=u.workspace_id and m.user_id=p_actor_id
    and m.role='owner' and m.state='active'
  join public.workspaces w on w.id=u.workspace_id and w.state='active'
  where p_actor_id is not null and u.workspace_id=p_workspace_id and u.upload_id=p_upload_id
$$;

create function private.list_provider_billing_export_uploads_for_owner_v1(
  p_actor_id uuid,p_workspace_id uuid
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_uploads jsonb;
begin
  if p_actor_id is null or p_workspace_id is null or not exists(
    select 1 from public.workspaces w join public.memberships m on m.workspace_id=w.id
    where w.id=p_workspace_id and w.state='active' and m.user_id=p_actor_id
      and m.role='owner' and m.state='active') then
    raise exception 'PROVIDER_BILLING_EXPORT_FORBIDDEN' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(private.provider_billing_export_upload_receipt_v1(q,false)
      order by q.created_at desc,q.upload_id desc),'[]'::jsonb)
    into v_uploads
    from (select u.* from private.provider_billing_export_uploads u
      where u.workspace_id=p_workspace_id
      order by u.created_at desc,u.upload_id desc limit 50) q;
  return jsonb_build_object('schemaVersion',1,'uploads',v_uploads);
end
$$;

create function private.read_provider_billing_export_upload_for_storage_v1(
  p_worker_id uuid,p_actor_id uuid,p_workspace_id uuid,p_upload_id uuid
) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('schemaVersion',1,'uploadId',u.upload_id,'state',u.state,
    'workspaceId',u.workspace_id,'provider',u.provider,'sha256',u.source_sha256,
    'byteLength',u.source_byte_length)
  from private.provider_billing_export_uploads u
  join public.workspaces w on w.id=u.workspace_id and w.state='active'
  join public.memberships m on m.workspace_id=u.workspace_id and m.user_id=p_actor_id
    and m.role='owner' and m.state='active'
  where p_worker_id is not null and p_actor_id is not null and u.workspace_id=p_workspace_id
    and u.upload_id=p_upload_id
$$;

alter function private.begin_provider_billing_export_upload_v1(uuid,uuid,jsonb) owner to noitra_rpc_owner;
alter function private.provider_billing_export_upload_receipt_v1(private.provider_billing_export_uploads,boolean) owner to noitra_rpc_owner;
alter function private.commit_provider_billing_export_upload_v1(uuid,uuid,uuid,uuid,text,text,integer) owner to noitra_rpc_owner;
alter function private.read_provider_billing_export_upload_for_owner_v1(uuid,uuid,uuid) owner to noitra_rpc_owner;
alter function private.list_provider_billing_export_uploads_for_owner_v1(uuid,uuid) owner to noitra_rpc_owner;
alter function private.read_provider_billing_export_upload_for_storage_v1(uuid,uuid,uuid,uuid) owner to noitra_rpc_owner;
revoke all on function private.begin_provider_billing_export_upload_v1(uuid,uuid,jsonb),
  private.provider_billing_export_upload_receipt_v1(private.provider_billing_export_uploads,boolean),
  private.commit_provider_billing_export_upload_v1(uuid,uuid,uuid,uuid,text,text,integer),
  private.read_provider_billing_export_upload_for_owner_v1(uuid,uuid,uuid),
  private.list_provider_billing_export_uploads_for_owner_v1(uuid,uuid),
  private.read_provider_billing_export_upload_for_storage_v1(uuid,uuid,uuid,uuid)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.begin_provider_billing_export_upload_v1(uuid,uuid,jsonb),
  private.read_provider_billing_export_upload_for_owner_v1(uuid,uuid,uuid),
  private.list_provider_billing_export_uploads_for_owner_v1(uuid,uuid) to noitra_web,postgres;
grant execute on function private.commit_provider_billing_export_upload_v1(uuid,uuid,uuid,uuid,text,text,integer),
  private.read_provider_billing_export_upload_for_storage_v1(uuid,uuid,uuid,uuid) to noitra_worker;

reset role;
revoke references (id) on public.workspaces from noitra_rpc_owner;
commit;
