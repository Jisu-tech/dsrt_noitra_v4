-- Persist append-only provider billing evidence without authorizing settlement.
begin;

-- Keep the tables owned by the SECURITY DEFINER boundary. RLS remains enabled
-- as defense in depth, while the capability owner can operate its own rows.
set local role noitra_rpc_owner;

create table private.provider_billing_imports (
  import_id uuid primary key,
  provider text not null check (provider in ('openai','anthropic')),
  source text not null check (source in ('openai_admin_costs_api','anthropic_usage_cost_analytics_api')),
  billing_account_ref text not null check (length(billing_account_ref) between 1 and 256
    and billing_account_ref !~ '[[:cntrl:]]'),
  query_start timestamptz not null,
  query_end timestamptz not null,
  state text not null default 'receiving' check (state in ('receiving','complete','incomplete')),
  page_count integer not null default 0 check (page_count between 0 and 1000),
  row_count bigint not null default 0 check (row_count between 0 and 1000000),
  source_bytes bigint not null default 0 check (source_bytes between 0 and 268435456),
  source_snapshot_at timestamptz,
  failure_code text check (failure_code is null or failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_by_worker uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  check (query_start < query_end),
  check ((provider='openai' and source='openai_admin_costs_api')
      or (provider='anthropic' and source='anthropic_usage_cost_analytics_api')),
  check ((state='receiving' and completed_at is null and failure_code is null)
      or (state='complete' and completed_at is not null and failure_code is null)
      or (state='incomplete' and completed_at is not null and failure_code is not null))
);

create table private.provider_billing_import_pages (
  import_id uuid not null references private.provider_billing_imports(import_id) on delete restrict,
  page_index integer not null check (page_index between 0 and 999),
  receipt jsonb not null check (jsonb_typeof(receipt)='object'),
  normalized_facts jsonb not null check (jsonb_typeof(normalized_facts)='array'
    and jsonb_array_length(normalized_facts) <= 100000),
  normalized_facts_digest text not null check (normalized_facts_digest ~ '^[0-9a-f]{64}$'),
  source_bucket text not null check (source_bucket='noitra-billing-source'),
  source_object_key text not null check (source_object_key ~
    '^(openai|anthropic)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9]{1,3}/[0-9a-f]{64}$'),
  source_body_digest text not null check (source_body_digest ~ '^[0-9a-f]{64}$'),
  source_byte_length integer not null check (source_byte_length between 1 and 8388608),
  persisted_at timestamptz not null default clock_timestamp(),
  primary key (import_id,page_index),
  check (receipt->>'schemaVersion'='1'),
  check (receipt->>'sourceBodyDigest'=source_body_digest),
  check (receipt->>'pageDigest' ~ '^[0-9a-f]{64}$'),
  check ((split_part(source_object_key,'/',1)='openai' and receipt->>'provider'='openai')
      or (split_part(source_object_key,'/',1)='anthropic' and receipt->>'provider'='anthropic')),
  check (split_part(source_object_key,'/',2)=import_id::text),
  check (split_part(source_object_key,'/',3)=page_index::text),
  check (split_part(source_object_key,'/',4)=source_body_digest),
  check ((receipt->>'rowCount')::integer=jsonb_array_length(normalized_facts))
);

create table private.provider_billing_import_events (
  event_id uuid primary key default gen_random_uuid(),
  import_id uuid not null references private.provider_billing_imports(import_id) on delete restrict,
  worker_id uuid not null,
  event_type text not null check (event_type in ('started','page_persisted','completed','incomplete')),
  page_index integer check (page_index between 0 and 999),
  reason_code text check (reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  occurred_at timestamptz not null default clock_timestamp(),
  check ((event_type='page_persisted' and page_index is not null and reason_code is null)
      or (event_type='incomplete' and page_index is null and reason_code is not null)
      or (event_type in ('started','completed') and page_index is null and reason_code is null))
);

create index provider_billing_imports_scope on private.provider_billing_imports
  (provider,billing_account_ref,query_start,query_end,state);
create unique index provider_billing_import_event_once on private.provider_billing_import_events
  (import_id,event_type,page_index) nulls not distinct;

create trigger provider_billing_import_pages_append_only
  before update or delete on private.provider_billing_import_pages
  for each row execute function private.reject_append_only_change();
create trigger provider_billing_import_events_append_only
  before update or delete on private.provider_billing_import_events
  for each row execute function private.reject_append_only_change();

alter table private.provider_billing_imports enable row level security;
alter table private.provider_billing_import_pages enable row level security;
alter table private.provider_billing_import_events enable row level security;
revoke all on private.provider_billing_imports,private.provider_billing_import_pages,
  private.provider_billing_import_events from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert,update on private.provider_billing_imports to noitra_rpc_owner;
grant select,insert on private.provider_billing_import_pages,private.provider_billing_import_events to noitra_rpc_owner;

create function private.billing_import_receipt_v1(p_import private.provider_billing_imports,p_replayed boolean)
returns jsonb language sql immutable security invoker set search_path = '' as $$
  select jsonb_build_object('schemaVersion',1,'importId',p_import.import_id,'state',p_import.state,
    'pageCount',p_import.page_count,'rowCount',p_import.row_count,'sourceBytes',p_import.source_bytes,
    'replayed',p_replayed)
$$;

create function private.begin_provider_billing_import_v1(p_worker uuid,p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_provider text;
  v_source text;
  v_account text;
  v_start timestamptz;
  v_end timestamptz;
  v_import private.provider_billing_imports%rowtype;
  v_inserted integer;
begin
  if p_worker is null or jsonb_typeof(p_request) is distinct from 'object'
     or p_request - array['schemaVersion','importId','provider','source','billingAccountRef','queryStartUtc','queryEndUtc']::text[] <> '{}'::jsonb
     or p_request ?& array['schemaVersion','importId','provider','source','billingAccountRef','queryStartUtc','queryEndUtc'] is not true
     or p_request->>'schemaVersion' is distinct from '1'
     or p_request->>'importId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_request->>'provider' not in ('openai','anthropic')
     or p_request->>'source' not in ('openai_admin_costs_api','anthropic_usage_cost_analytics_api')
     or (p_request->>'provider'='openai' and p_request->>'source'<>'openai_admin_costs_api')
     or (p_request->>'provider'='anthropic' and p_request->>'source'<>'anthropic_usage_cost_analytics_api')
     or p_request->>'billingAccountRef' is null or length(p_request->>'billingAccountRef') not between 1 and 256
     or p_request->>'billingAccountRef' ~ '[[:cntrl:]]'
     or p_request->>'queryStartUtc' is null or p_request->>'queryEndUtc' is null then
    raise exception 'INVALID_PROVIDER_BILLING_IMPORT' using errcode = '22023';
  end if;
  v_id := (p_request->>'importId')::uuid;
  v_provider := p_request->>'provider';
  v_source := p_request->>'source';
  v_account := p_request->>'billingAccountRef';
  v_start := (p_request->>'queryStartUtc')::timestamptz;
  v_end := (p_request->>'queryEndUtc')::timestamptz;
  if v_start >= v_end then raise exception 'INVALID_PROVIDER_BILLING_RANGE' using errcode = '22023'; end if;
  insert into private.provider_billing_imports(import_id,provider,source,billing_account_ref,
    query_start,query_end,created_by_worker)
  values(v_id,v_provider,v_source,v_account,v_start,v_end,p_worker)
  on conflict(import_id) do nothing;
  get diagnostics v_inserted = row_count;
  select * into v_import from private.provider_billing_imports i where i.import_id=v_id for update;
  if not found or v_import.provider<>v_provider or v_import.source<>v_source
     or v_import.billing_account_ref<>v_account or v_import.query_start<>v_start or v_import.query_end<>v_end then
    raise exception 'PROVIDER_BILLING_IMPORT_IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;
  if v_inserted=1 then
    insert into private.provider_billing_import_events(import_id,worker_id,event_type)
    values(v_id,p_worker,'started');
  end if;
  return private.billing_import_receipt_v1(v_import,v_inserted=0);
end
$$;

create function private.append_provider_billing_import_page_v1(p_worker uuid,p_import_id uuid,p_page jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_import private.provider_billing_imports%rowtype;
  v_existing private.provider_billing_import_pages%rowtype;
  v_receipt jsonb;
  v_facts jsonb;
  v_key text;
  v_digest text;
  v_byte_length integer;
  v_page_index integer;
  v_rows integer;
  v_inserted integer;
  v_previous jsonb;
  v_snapshot timestamptz;
  v_fact jsonb;
  v_dimension record;
begin
  if p_worker is null or p_import_id is null or jsonb_typeof(p_page) is distinct from 'object'
     or p_page - array['schemaVersion','importId','pageIndex','facts','receipt','sourceBucket','sourceObjectKey','sourceByteLength']::text[] <> '{}'::jsonb
     or p_page ?& array['schemaVersion','importId','pageIndex','facts','receipt','sourceBucket','sourceObjectKey','sourceByteLength'] is not true
     or p_page->>'schemaVersion' is distinct from '1'
     or p_page->>'importId' is distinct from p_import_id::text
     or p_page->>'pageIndex' !~ '^(0|[1-9][0-9]{0,2})$'
     or jsonb_typeof(p_page->'facts') is distinct from 'array'
     or jsonb_array_length(p_page->'facts')>100000
     or jsonb_typeof(p_page->'receipt') is distinct from 'object'
     or p_page->>'sourceBucket' is distinct from 'noitra-billing-source'
     or p_page->>'sourceByteLength' !~ '^[1-9][0-9]{0,7}$'
     or octet_length(convert_to(p_page::text,'UTF8'))>16777216 then
    raise exception 'INVALID_PROVIDER_BILLING_PAGE' using errcode = '22023';
  end if;
  v_page_index := (p_page->>'pageIndex')::integer;
  v_receipt := p_page->'receipt';
  v_facts := p_page->'facts';
  v_key := p_page->>'sourceObjectKey';
  v_digest := v_receipt->>'sourceBodyDigest';
  v_byte_length := (p_page->>'sourceByteLength')::integer;
  v_rows := jsonb_array_length(v_facts);
  if v_byte_length>8388608
     or v_key !~ '^(openai|anthropic)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9]{1,3}/[0-9a-f]{64}$'
     or v_digest !~ '^[0-9a-f]{64}$'
     or v_receipt->>'schemaVersion' is distinct from '1'
     or v_receipt->>'pageDigest' !~ '^[0-9a-f]{64}$'
     or (v_receipt->>'rowCount')::integer<>v_rows
     or (v_receipt->>'hasMore')::boolean is distinct from (v_receipt->>'nextCursorDigest' is not null)
     or split_part(v_key,'/',2)<>p_import_id::text or split_part(v_key,'/',3)<>v_page_index::text
     or split_part(v_key,'/',4)<>v_digest or split_part(v_key,'/',1)<>v_receipt->>'provider' then
    raise exception 'INVALID_PROVIDER_BILLING_PAGE_RECEIPT' using errcode = '22023';
  end if;
  select * into v_import from private.provider_billing_imports i where i.import_id=p_import_id for update;
  if not found then raise exception 'PROVIDER_BILLING_IMPORT_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_import.state<>'receiving' then raise exception 'PROVIDER_BILLING_IMPORT_CLOSED' using errcode = '55000'; end if;
  if v_receipt->>'provider' is distinct from v_import.provider
     or v_receipt->>'source' is distinct from v_import.source
     or v_receipt->>'billingAccountRef' is distinct from v_import.billing_account_ref
     or (v_receipt->>'queryStartUtc')::timestamptz is distinct from v_import.query_start
     or (v_receipt->>'queryEndUtc')::timestamptz is distinct from v_import.query_end
     or exists(select 1 from jsonb_array_elements(v_facts) f(value)
       where f.value->>'schemaVersion' is distinct from '1'
          or f.value->>'provider' is distinct from v_import.provider
          or f.value->>'source' is distinct from v_import.source
          or f.value->>'billingAccountRef' is distinct from v_import.billing_account_ref
          or f.value->>'currency' is distinct from 'USD'
          or f.value->>'sourceRowDigest' !~ '^[0-9a-f]{64}$') then
    raise exception 'PROVIDER_BILLING_PAGE_SCOPE_MISMATCH' using errcode = '23514';
  end if;
  for v_fact in select value from jsonb_array_elements(v_facts) loop
    if jsonb_typeof(v_fact) is distinct from 'object'
       or v_fact - array['schemaVersion','provider','source','billingAccountRef','periodStartUtc','periodEndUtc',
         'currency','amountUsdSubmicros','listAmountUsdSubmicros','dimensions','sourceRowDigest','sourceSnapshotAtUtc']::text[] <> '{}'::jsonb
       or v_fact ?& array['schemaVersion','provider','source','billingAccountRef','periodStartUtc','periodEndUtc',
         'currency','amountUsdSubmicros','listAmountUsdSubmicros','dimensions','sourceRowDigest','sourceSnapshotAtUtc'] is not true
       or jsonb_typeof(v_fact->'schemaVersion') is distinct from 'number'
       or v_fact->>'provider' is distinct from v_import.provider
       or v_fact->>'source' is distinct from v_import.source
       or v_fact->>'billingAccountRef' is distinct from v_import.billing_account_ref
       or v_fact->>'currency' is distinct from 'USD'
       or jsonb_typeof(v_fact->'amountUsdSubmicros') is distinct from 'string'
       or v_fact->>'amountUsdSubmicros' !~ '^(0|[1-9][0-9]{0,29})$'
       or (v_fact->'listAmountUsdSubmicros'<>'null'::jsonb and
          (jsonb_typeof(v_fact->'listAmountUsdSubmicros') is distinct from 'string'
           or v_fact->>'listAmountUsdSubmicros' !~ '^(0|[1-9][0-9]{0,29})$'))
       or jsonb_typeof(v_fact->'dimensions') is distinct from 'object'
       or (v_fact->>'periodStartUtc')::timestamptz < v_import.query_start
       or (v_fact->>'periodEndUtc')::timestamptz > v_import.query_end
       or (v_fact->>'periodStartUtc')::timestamptz >= (v_fact->>'periodEndUtc')::timestamptz
       or v_fact->>'sourceRowDigest' !~ '^[0-9a-f]{64}$'
       or jsonb_typeof(v_fact->'sourceSnapshotAtUtc') not in ('string','null')
       or (v_import.provider='anthropic' and v_fact->>'sourceSnapshotAtUtc' is distinct from v_receipt->>'sourceSnapshotAtUtc')
       or (v_import.provider='openai' and v_fact->'sourceSnapshotAtUtc'<>'null'::jsonb) then
      raise exception 'PROVIDER_BILLING_FACT_INVALID' using errcode = '23514';
    end if;
    if (select count(*) from jsonb_object_keys(v_fact->'dimensions'))>64 then
      raise exception 'PROVIDER_BILLING_DIMENSION_LIMIT' using errcode = '22023';
    end if;
    for v_dimension in select key,value from jsonb_each(v_fact->'dimensions') loop
      if length(v_dimension.key) not between 1 and 64
         or jsonb_typeof(v_dimension.value) not in ('string','null')
         or (jsonb_typeof(v_dimension.value)='string' and length(v_dimension.value #>> '{}')>512) then
        raise exception 'PROVIDER_BILLING_DIMENSION_INVALID' using errcode = '23514';
      end if;
    end loop;
  end loop;
  select * into v_existing from private.provider_billing_import_pages p
   where p.import_id=p_import_id and p.page_index=v_page_index;
  if found then
    if v_existing.receipt=v_receipt and v_existing.normalized_facts=v_facts
       and v_existing.source_object_key=v_key and v_existing.source_byte_length=v_byte_length then
      return private.billing_import_receipt_v1(v_import,true);
    end if;
    raise exception 'PROVIDER_BILLING_PAGE_IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;
  if v_page_index<>v_import.page_count or v_page_index>=1000
     or v_import.row_count+v_rows>1000000 or v_import.source_bytes+v_byte_length>268435456 then
    raise exception 'PROVIDER_BILLING_PAGE_SEQUENCE_OR_LIMIT_INVALID' using errcode = '22023';
  end if;
  if v_page_index=0 then
    if v_receipt->>'requestCursorDigest' is not null then
      raise exception 'PROVIDER_BILLING_CURSOR_CHAIN_INVALID' using errcode = '23514';
    end if;
  else
    select p.receipt into v_previous from private.provider_billing_import_pages p
     where p.import_id=p_import_id and p.page_index=v_page_index-1;
    if not found or v_previous->>'hasMore' is distinct from 'true'
       or v_previous->>'nextCursorDigest' is distinct from v_receipt->>'requestCursorDigest' then
      raise exception 'PROVIDER_BILLING_CURSOR_CHAIN_INVALID' using errcode = '23514';
    end if;
  end if;
  if v_import.provider='anthropic' then
    v_snapshot := (v_receipt->>'sourceSnapshotAtUtc')::timestamptz;
    if v_snapshot is null or (v_import.source_snapshot_at is not null and v_import.source_snapshot_at<>v_snapshot) then
      raise exception 'PROVIDER_BILLING_SNAPSHOT_CHANGED' using errcode = '23514';
    end if;
  elsif v_receipt->>'sourceSnapshotAtUtc' is not null then
    raise exception 'PROVIDER_BILLING_SNAPSHOT_UNEXPECTED' using errcode = '23514';
  end if;
  insert into private.provider_billing_import_pages(import_id,page_index,receipt,normalized_facts,
    normalized_facts_digest,source_bucket,source_object_key,source_body_digest,source_byte_length)
  values(p_import_id,v_page_index,v_receipt,v_facts,
    encode(extensions.digest(convert_to(v_facts::text,'UTF8'),'sha256'),'hex'),
    'noitra-billing-source',v_key,v_digest,v_byte_length);
  update private.provider_billing_imports set page_count=page_count+1,row_count=row_count+v_rows,
    source_bytes=source_bytes+v_byte_length,
    source_snapshot_at=coalesce(source_snapshot_at,v_snapshot)
   where import_id=p_import_id returning * into v_import;
  insert into private.provider_billing_import_events(import_id,worker_id,event_type,page_index)
  values(p_import_id,p_worker,'page_persisted',v_page_index);
  return private.billing_import_receipt_v1(v_import,false);
end
$$;

create function private.complete_provider_billing_import_v1(
  p_worker uuid,p_import_id uuid,p_expected_page_count integer,p_expected_row_count bigint
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_import private.provider_billing_imports%rowtype;
  v_last jsonb;
begin
  if p_worker is null or p_import_id is null or p_expected_page_count not between 1 and 1000
     or p_expected_row_count not between 0 and 1000000 then
    raise exception 'INVALID_PROVIDER_BILLING_COMPLETION' using errcode = '22023';
  end if;
  select * into v_import from private.provider_billing_imports i where i.import_id=p_import_id for update;
  if not found then raise exception 'PROVIDER_BILLING_IMPORT_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_import.state='complete' then
    if v_import.page_count=p_expected_page_count and v_import.row_count=p_expected_row_count then
      return private.billing_import_receipt_v1(v_import,true);
    end if;
    raise exception 'PROVIDER_BILLING_COMPLETION_IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;
  if v_import.state<>'receiving' or v_import.page_count<>p_expected_page_count
     or v_import.row_count<>p_expected_row_count or v_import.page_count=0 then
    raise exception 'PROVIDER_BILLING_IMPORT_INCOMPLETE' using errcode = '23514';
  end if;
  select p.receipt into v_last from private.provider_billing_import_pages p
   where p.import_id=p_import_id and p.page_index=v_import.page_count-1;
  if not found or v_last->>'hasMore' is distinct from 'false'
     or (v_import.provider='anthropic' and v_import.source_snapshot_at is null) then
    raise exception 'PROVIDER_BILLING_SOURCE_NOT_COMPLETE' using errcode = '23514';
  end if;
  update private.provider_billing_imports set state='complete',completed_at=clock_timestamp()
   where import_id=p_import_id returning * into v_import;
  insert into private.provider_billing_import_events(import_id,worker_id,event_type)
  values(p_import_id,p_worker,'completed');
  return private.billing_import_receipt_v1(v_import,false);
end
$$;

create function private.fail_provider_billing_import_v1(p_worker uuid,p_import_id uuid,p_reason_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_import private.provider_billing_imports%rowtype;
begin
  if p_worker is null or p_import_id is null or p_reason_code is null
     or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' then
    raise exception 'INVALID_PROVIDER_BILLING_FAILURE' using errcode = '22023';
  end if;
  select * into v_import from private.provider_billing_imports i where i.import_id=p_import_id for update;
  if not found then raise exception 'PROVIDER_BILLING_IMPORT_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_import.state='complete' then raise exception 'PROVIDER_BILLING_IMPORT_ALREADY_COMPLETE' using errcode = '55000'; end if;
  if v_import.state='incomplete' then
    if v_import.failure_code=p_reason_code then return private.billing_import_receipt_v1(v_import,true); end if;
    raise exception 'PROVIDER_BILLING_FAILURE_IDEMPOTENCY_CONFLICT' using errcode = '23505';
  end if;
  update private.provider_billing_imports set state='incomplete',failure_code=p_reason_code,
    completed_at=clock_timestamp() where import_id=p_import_id returning * into v_import;
  insert into private.provider_billing_import_events(import_id,worker_id,event_type,reason_code)
  values(p_import_id,p_worker,'incomplete',p_reason_code);
  return private.billing_import_receipt_v1(v_import,false);
end
$$;

alter function private.billing_import_receipt_v1(private.provider_billing_imports,boolean) owner to noitra_rpc_owner;
alter function private.begin_provider_billing_import_v1(uuid,jsonb) owner to noitra_rpc_owner;
alter function private.append_provider_billing_import_page_v1(uuid,uuid,jsonb) owner to noitra_rpc_owner;
alter function private.complete_provider_billing_import_v1(uuid,uuid,integer,bigint) owner to noitra_rpc_owner;
alter function private.fail_provider_billing_import_v1(uuid,uuid,text) owner to noitra_rpc_owner;
revoke all on function private.billing_import_receipt_v1(private.provider_billing_imports,boolean),
  private.begin_provider_billing_import_v1(uuid,jsonb),
  private.append_provider_billing_import_page_v1(uuid,uuid,jsonb),
  private.complete_provider_billing_import_v1(uuid,uuid,integer,bigint),
  private.fail_provider_billing_import_v1(uuid,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.begin_provider_billing_import_v1(uuid,jsonb),
  private.append_provider_billing_import_page_v1(uuid,uuid,jsonb),
  private.complete_provider_billing_import_v1(uuid,uuid,integer,bigint),
  private.fail_provider_billing_import_v1(uuid,uuid,text) to noitra_worker;

reset role;
commit;
