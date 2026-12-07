-- Add the dedicated Mistral text Chat Completions surface to database route,
-- send-permit, and calibration gates. The exact pinned definitions must match
-- the hosted PostgreSQL 17 baseline at migration 20261130000024.
begin;

do $migration$
begin
  if current_setting('server_version_num')::integer / 10000 <> 17 then
    raise exception 'MISTRAL_SURFACE_MIGRATION_POSTGRES_MAJOR_UNQUALIFIED' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('noitra_rpc_owner') is null then
    raise exception 'MISTRAL_SURFACE_MIGRATION_RPC_OWNER_MISSING' using errcode = '55000';
  end if;
end
$migration$;

set local role noitra_rpc_owner;

create function private._noitra_apply_surface_patches_v1(
  p_target regprocedure,
  p_expected_definition_digest text,
  p_patches jsonb
)
returns void
language plpgsql
set search_path to ''
as $function$
declare
  v_definition text;
  v_patch record;
  v_occurrences integer;
  v_expected_occurrences integer;
  v_patch_no integer := 0;
begin
  if p_target is null or p_expected_definition_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_patches) is distinct from 'array'
     or jsonb_array_length(p_patches) = 0 then
    raise exception 'MISTRAL_SURFACE_PATCH_INPUT_INVALID' using errcode = '55000';
  end if;
  v_definition := pg_catalog.pg_get_functiondef(p_target);
  if encode(extensions.digest(convert_to(v_definition,'UTF8'),'sha256'),'hex')
      is distinct from p_expected_definition_digest then
    raise exception 'MISTRAL_SURFACE_PATCH_BASELINE_MISMATCH:%', p_target::text using errcode = '55000';
  end if;
  for v_patch in
    select item.value as patch, item.value->>'before_text' as before_text,
           item.value->>'after_text' as after_text
      from pg_catalog.jsonb_array_elements(p_patches) item(value)
  loop
    v_patch_no := v_patch_no + 1;
    if v_patch.before_text is null or v_patch.before_text = '' or v_patch.after_text is null then
      raise exception 'MISTRAL_SURFACE_PATCH_ENTRY_INVALID:%', p_target::text using errcode = '55000';
    end if;
    v_expected_occurrences := coalesce((v_patch.patch->>'expected_occurrences')::integer, 1);
    v_occurrences := (length(v_definition) - length(replace(v_definition, v_patch.before_text, '')))
      / length(v_patch.before_text);
    if v_expected_occurrences < 1 or v_expected_occurrences > 8 or v_occurrences <> v_expected_occurrences then
      raise exception 'MISTRAL_SURFACE_PATCH_ANCHOR_MISMATCH:%:patch:%:expected:%:observed:%',
        p_target::text, v_patch_no, v_expected_occurrences, v_occurrences using errcode = '55000';
    end if;
    v_definition := replace(v_definition, v_patch.before_text, v_patch.after_text);
  end loop;
  execute v_definition;
end
$function$;

select private._noitra_apply_surface_patches_v1(
  'private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure,
  '51fab7c131d12d2e03347ea738bdd2cc73fcea6b56c022e29d7eb103dd874309',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$endpoint.surface_id in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$before$,
    'after_text',  $after$endpoint.surface_id in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$after$))
);

select private._noitra_apply_surface_patches_v1(
  'private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure,
  '72dda9a25f400115a6f82ea678c96d4974a253cfb7c159d23d79fe94c5c0b24c',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.cohere.chat-v2-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'cohere_chat_v2_sse_v1')) then$before$,
    'after_text',  $after$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.cohere.chat-v2-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'cohere_chat_v2_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.mistral.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'mistral_chat_completions_sse_v1')) then$after$))
);

select private._noitra_apply_surface_patches_v1(
  'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure,
  '79356611b82586f58f2ad6730b18ae0e790ffe87ce70bc9de9123b5c1ee2a727',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$when 'cohere_chat_v2_sse_v1' then '/v2/chat' end) as request_path$before$,
      'after_text',  $after$when 'cohere_chat_v2_sse_v1' then '/v2/chat'
      when 'mistral_chat_completions_sse_v1' then '/v1/chat/completions' end) as request_path$after$),
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1', 'mistral_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$        or (endpoint.surface_id = 'cohere_chat_v2_sse_v1'
          and right(api_path.request_path, length('/v2/chat')) = '/v2/chat'))$before$,
      'after_text',  $after$        or (endpoint.surface_id = 'cohere_chat_v2_sse_v1'
          and right(api_path.request_path, length('/v2/chat')) = '/v2/chat')
        or (endpoint.surface_id = 'mistral_chat_completions_sse_v1'
          and right(api_path.request_path, length('/v1/chat/completions')) = '/v1/chat/completions'))$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  '421512381fbced76522c7c688423cf13ac9f778c09e2daf5855efe37967916e0',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$before$,
      'after_text',  $after$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  'dd9c2b6d7701d408f8d32d0e4c6c91ea880a78bad64876e16f347c7494b0b919',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure,
  '008b38d8d06bf2c10b7a2323b00fc97b96fcd6241fbefa16a11a8bf0859f2c1d',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$        when 'cohere_chat_v2_sse_v1' then 'noitra.cohere.chat-v2-sse.v1'
        else null end,$before$,
      'after_text',  $after$        when 'cohere_chat_v2_sse_v1' then 'noitra.cohere.chat-v2-sse.v1'
        when 'mistral_chat_completions_sse_v1' then 'noitra.mistral.chat-completions-sse.v1'
        else null end,$after$),
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)'::regprocedure,
  '115bddaf72097e6b07e362f98ed22a93a4d6be1a53e76ffc3a37a3d5406a3503',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)'::regprocedure,
  '71ad740f39794f4abd68097286f18212bdf4903a5add13a59f29c6a6cf35e4ce',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$before$,
      'after_text',  $after$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$or v_profile->>'adapterRevision' not in ('noitra.openai.chat-completions-sse.v1','noitra.fireworks.chat-completions-sse.v1','noitra.anthropic.messages-sse.v1','noitra.xai.responses-sse.v1','noitra.cohere.chat-v2-sse.v1')$before$,
      'after_text',  $after$or v_profile->>'adapterRevision' not in ('noitra.openai.chat-completions-sse.v1','noitra.fireworks.chat-completions-sse.v1','noitra.anthropic.messages-sse.v1','noitra.xai.responses-sse.v1','noitra.cohere.chat-v2-sse.v1','noitra.mistral.chat-completions-sse.v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1')$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1')
     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1') then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1')
     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1') then$after$),
    jsonb_build_object(
      'before_text', $before$('fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$before$,
      'after_text',  $after$('fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$after$)
  )
);

drop function private._noitra_apply_surface_patches_v1(regprocedure,text,jsonb);
reset role;
commit;
