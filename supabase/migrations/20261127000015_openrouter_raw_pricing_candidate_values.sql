-- Preserve bounded OpenRouter pricing JSON exactly as candidate evidence.
-- Nested pricing structures remain raw and cannot become tariffs or routes.
begin;

set local role noitra_rpc_owner;
create or replace function private.valid_registry_openrouter_route_fact_candidate_v1(p_candidate jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_facts jsonb;
  v_evidence jsonb;
  v_item jsonb;
  v_key text;
  v_value jsonb;
begin
  if p_candidate is null or jsonb_typeof(p_candidate) <> 'object'
     or (select count(*) from jsonb_object_keys(p_candidate)) <> 11
     or exists(select 1 from jsonb_object_keys(p_candidate) k where k not in
       ('schemaVersion','providerKey','sourceManifestId','sourceKey','sourceScopeDigest','parserRevision',
        'modelId','displayName','facts','evidence','disposition'))
     or p_candidate->>'schemaVersion' <> '1' or p_candidate->>'providerKey' <> 'openrouter'
     or p_candidate->>'sourceKey' <> 'openrouter.public-route-facts'
     or p_candidate->>'parserRevision' <> 'openrouter.route-facts.v1'
     or p_candidate->>'disposition' <> 'candidate_only_no_route_authority'
     or coalesce(p_candidate->>'sourceManifestId','') !~* '^[0-9a-f-]{36}$'
     or coalesce(p_candidate->>'sourceScopeDigest','') !~ '^[0-9a-f]{64}$'
     or coalesce(p_candidate->>'modelId','') = '' or length(p_candidate->>'modelId') > 512
     or (p_candidate->>'modelId') ~ '[[:cntrl:][:space:]]'
     or coalesce(p_candidate->>'displayName','') = '' or length(p_candidate->>'displayName') > 256
     or (p_candidate->>'displayName') ~ '[[:cntrl:]]' then
    return false;
  end if;

  v_facts := p_candidate->'facts';
  if jsonb_typeof(v_facts) <> 'object' or (select count(*) from jsonb_object_keys(v_facts)) <> 10
     or exists(select 1 from jsonb_object_keys(v_facts) k where k not in
       ('providerContextLengthTokens','topProviderContextLengthTokens','topProviderMaxCompletionTokens',
        'inputModalities','outputModalities','rawPricingValues','supportedParameters','endpointPaths',
        'tokenizer','topProviderModerated')) then
    return false;
  end if;

  foreach v_key in array array['providerContextLengthTokens','topProviderContextLengthTokens','topProviderMaxCompletionTokens'] loop
    v_value := v_facts->v_key;
    if jsonb_typeof(v_value) not in ('null','number')
       or (jsonb_typeof(v_value) = 'number' and (v_value::text !~ '^[1-9][0-9]{0,7}$' or (v_value::text)::bigint > 10000000)) then
      return false;
    end if;
  end loop;
  foreach v_key in array array['inputModalities','outputModalities','supportedParameters','endpointPaths'] loop
    v_value := v_facts->v_key;
    if jsonb_typeof(v_value) not in ('null','array') then return false; end if;
    if jsonb_typeof(v_value) = 'array' and jsonb_array_length(v_value) > 256 then return false; end if;
    if jsonb_typeof(v_value) = 'array' then
      for v_item in select value from jsonb_array_elements(v_value) as item(value) loop
        if jsonb_typeof(v_item) <> 'string' or length(v_item#>>'{}') not between 1 and 128
           or (v_item#>>'{}') ~ '[[:cntrl:]]' then return false; end if;
      end loop;
    end if;
  end loop;
  if jsonb_typeof(v_facts->'rawPricingValues') not in ('null','object') then return false; end if;
  if jsonb_typeof(v_facts->'rawPricingValues') = 'object' then
    if (select count(*) from jsonb_object_keys(v_facts->'rawPricingValues')) > 64
       or octet_length(convert_to((v_facts->'rawPricingValues')::text, 'UTF8')) > 8192
       or exists(select 1 from jsonb_object_keys(v_facts->'rawPricingValues') k
         where k !~ '^[a-z][a-z0-9._:-]{0,63}$') then return false; end if;
  end if;
  if jsonb_typeof(v_facts->'tokenizer') not in ('null','string')
     or (jsonb_typeof(v_facts->'tokenizer') = 'string' and length(v_facts->>'tokenizer') not between 1 and 128)
     or jsonb_typeof(v_facts->'topProviderModerated') not in ('null','boolean') then return false; end if;

  v_evidence := p_candidate->'evidence';
  if jsonb_typeof(v_evidence) <> 'array' or jsonb_array_length(v_evidence) <> 1 then return false; end if;
  for v_item in select value from jsonb_array_elements(v_evidence) as evidence(value) loop
    if jsonb_typeof(v_item) <> 'object' or (select count(*) from jsonb_object_keys(v_item)) <> 4
       or exists(select 1 from jsonb_object_keys(v_item) k where k not in ('observationId','responseDigest','verifiedUri','fetchedAtUtc'))
       or coalesce(v_item->>'observationId','') !~* '^[0-9a-f-]{36}$'
       or coalesce(v_item->>'responseDigest','') !~ '^[0-9a-f]{64}$'
       or coalesce(v_item->>'verifiedUri','') !~ '^https://openrouter\.ai/api/v1/models$'
       or coalesce(v_item->>'fetchedAtUtc','') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$' then
      return false;
    end if;
  end loop;
  return true;
exception when others then
  return false;
end
$$;
reset role;

commit;
