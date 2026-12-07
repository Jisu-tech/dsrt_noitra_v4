-- Preserve provider-reported USD ticks losslessly in the content-free usage ledger.
-- This extends observation validation only; tariff pricing and send authority remain unchanged.

begin;
set local role noitra_rpc_owner;

create or replace function private.valid_execution_provider_observation_metadata_v1(p_metadata jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
  return (
  select case
    when jsonb_typeof(p_metadata) <> 'object'
      or p_metadata - array['schemaVersion','attemptId','sequence','observedAtUtc','frame','digest']::text[] <> '{}'::jsonb
      or p_metadata ?& array['schemaVersion','attemptId','sequence','observedAtUtc','frame','digest'] is not true
      or p_metadata->>'schemaVersion' <> '1'
      or p_metadata->>'attemptId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      or p_metadata->>'sequence' !~ '^[1-9][0-9]{0,9}$'
      or (p_metadata->>'sequence')::numeric > 2147483647
      or p_metadata->>'observedAtUtc' is null
      or p_metadata->>'digest' !~ '^[0-9a-f]{64}$'
      or jsonb_typeof(p_metadata->'frame') <> 'object'
      or (p_metadata->'frame') ?| array['text','content','remoteRequestId','prompt','requestPayload','credential','apiKey','secret']
      then false
    when p_metadata#>>'{frame,kind}' = 'opened' then
      (p_metadata->'frame') - array['kind','observedModelDigest']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','observedModelDigest']
      and (p_metadata#>>'{frame,observedModelDigest}' is null
        or p_metadata#>>'{frame,observedModelDigest}' ~ '^[0-9a-f]{64}$')
    when p_metadata#>>'{frame,kind}' = 'delta' then
      (p_metadata->'frame') - array['kind','itemId','index','textByteLength']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','itemId','index','textByteLength']
      and p_metadata#>>'{frame,itemId}' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
      and p_metadata#>>'{frame,index}' ~ '^(0|[1-9][0-9]{0,3})$'
      and (p_metadata#>>'{frame,index}')::integer <= 1023
      and p_metadata#>>'{frame,textByteLength}' ~ '^(0|[1-9][0-9]{0,4})$'
      and (p_metadata#>>'{frame,textByteLength}')::integer <= 65536
    when p_metadata#>>'{frame,kind}' = 'usage' then
      (p_metadata->'frame') - array['kind','categories','aggregation']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','categories','aggregation']
      and jsonb_typeof(p_metadata#>'{frame,categories}') = 'array'
      and jsonb_array_length(p_metadata#>'{frame,categories}') <= 64
      and p_metadata#>>'{frame,aggregation}' in ('delta','snapshot','final')
      and not exists (
        select 1 from jsonb_array_elements(p_metadata#>'{frame,categories}') x(value)
         where jsonb_typeof(x.value) <> 'object'
            or x.value - array['observationKey','providerCategory','canonicalCategory','unit','scope','amount','sequence']::text[] <> '{}'::jsonb
            or x.value ?& array['observationKey','providerCategory','canonicalCategory','unit','scope','amount','sequence'] is not true
            or x.value->>'observationKey' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or length(x.value->>'providerCategory') not between 1 and 128
            or x.value->>'canonicalCategory' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or x.value->>'scope' !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            or x.value->>'unit' not in ('token','image','audio_millisecond','request','byte','millisecond','accelerator_millisecond','usd_microunit','usd_tick')
            or x.value->>'amount' !~ '^(0|[1-9][0-9]{0,23})$'
            or x.value->>'sequence' !~ '^[1-9][0-9]{0,9}$'
            or (x.value->>'sequence')::numeric > 2147483647
      )
    when p_metadata#>>'{frame,kind}' = 'terminal' then
      (p_metadata->'frame') - array['kind','finish','observedModelDigest']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','finish','observedModelDigest']
      and p_metadata#>>'{frame,finish}' in ('complete','length','refusal','tool_request','cancelled','error')
      and (p_metadata#>>'{frame,observedModelDigest}' is null
        or p_metadata#>>'{frame,observedModelDigest}' ~ '^[0-9a-f]{64}$')
    when p_metadata#>>'{frame,kind}' = 'fault' then
      (p_metadata->'frame') - array['kind','code','retryClass']::text[] = '{}'::jsonb
      and (p_metadata->'frame') ?& array['kind','code','retryClass']
      and p_metadata#>>'{frame,code}' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
      and p_metadata#>>'{frame,retryClass}' in ('never','known_not_sent','ambiguous')
    else false
  end
  );
exception when others then
  return false;
end
$$;

commit;
