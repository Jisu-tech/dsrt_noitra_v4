-- Add the already implemented Cohere Chat v2 text stream to the database route
-- gates. This migration patches the exact PostgreSQL 17 function definitions
-- installed by 20261129000005; any out-of-band or newer definition fails closed.
-- The route still requires the existing model review, endpoint publication,
-- capability, tariff, health, consent, policy, credential, calibration, and
-- global release gates. This does not release model execution by itself.
begin;

do $migration$
begin
  if current_setting('server_version_num')::integer / 10000 <> 17 then
    raise exception 'COHERE_SURFACE_MIGRATION_POSTGRES_MAJOR_UNQUALIFIED' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('noitra_rpc_owner') is null then
    raise exception 'COHERE_SURFACE_MIGRATION_RPC_OWNER_MISSING' using errcode = '55000';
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
begin
  if p_target is null
     or p_expected_definition_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_patches) is distinct from 'array'
     or jsonb_array_length(p_patches) = 0 then
    raise exception 'COHERE_SURFACE_PATCH_INPUT_INVALID' using errcode = '55000';
  end if;

  v_definition := pg_catalog.pg_get_functiondef(p_target);
  if encode(extensions.digest(convert_to(v_definition,'UTF8'),'sha256'),'hex')
      is distinct from p_expected_definition_digest then
    raise exception 'COHERE_SURFACE_PATCH_BASELINE_MISMATCH:%', p_target::text using errcode = '55000';
  end if;

  for v_patch in
    select item.value as patch,
           item.value->>'before_text' as before_text, item.value->>'after_text' as after_text
      from pg_catalog.jsonb_array_elements(p_patches) item(value)
  loop
    if v_patch.before_text is null or v_patch.before_text = '' or v_patch.after_text is null then
      raise exception 'COHERE_SURFACE_PATCH_ENTRY_INVALID:%', p_target::text using errcode = '55000';
    end if;
    v_expected_occurrences := coalesce((v_patch.patch->>'expected_occurrences')::integer, 1);
    if v_expected_occurrences < 1 or v_expected_occurrences > 8 then
      raise exception 'COHERE_SURFACE_PATCH_COUNT_INVALID:%', p_target::text using errcode = '55000';
    end if;
    v_occurrences := (length(v_definition) - length(replace(v_definition, v_patch.before_text, '')))
      / length(v_patch.before_text);
    if v_occurrences <> v_expected_occurrences then
      raise exception 'COHERE_SURFACE_PATCH_ANCHOR_MISMATCH:%', p_target::text using errcode = '55000';
    end if;
    v_definition := replace(v_definition, v_patch.before_text, v_patch.after_text);
  end loop;

  execute v_definition;
end
$function$;

select private._noitra_apply_surface_patches_v1(
  'private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure,
  '1d9b778f0d6d118063a766b4b79ba936f9555e6346741ae986a225dcb5b84340',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$endpoint.surface_id in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')$before$,
    'after_text',  $after$endpoint.surface_id in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$after$))
);

select private._noitra_apply_surface_patches_v1(
  'private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure,
  '054c56222730d6ae66f7a48e0e33b7103d506b1eeb1ae4cda0befc931b3c167a',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.xai.responses-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'xai_responses_sse_v1')) then$before$,
    'after_text',  $after$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.xai.responses-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'xai_responses_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.cohere.chat-v2-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'cohere_chat_v2_sse_v1')) then$after$))
);

select private._noitra_apply_surface_patches_v1(
  'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure,
  '9d99757299ad12c9036d0e0ff4ccf0008a9d9a628cd525e9c88baa2826664fb5',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$      when 'xai_responses_sse_v1' then '/v1/responses' end) as request_path) api_path on true$before$,
      'after_text',  $after$      when 'xai_responses_sse_v1' then '/v1/responses'
      when 'cohere_chat_v2_sse_v1' then '/v2/chat' end) as request_path) api_path on true$after$),
    jsonb_build_object(
      'before_text', $before$and endpoint.surface_id in ('openai_chat_completions_sse_v1', 'fireworks_chat_completions_sse_v1', 'anthropic_messages_sse_v1', 'xai_responses_sse_v1')$before$,
      'after_text',  $after$and endpoint.surface_id in ('openai_chat_completions_sse_v1', 'fireworks_chat_completions_sse_v1', 'anthropic_messages_sse_v1', 'xai_responses_sse_v1', 'cohere_chat_v2_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$        or (endpoint.surface_id = 'xai_responses_sse_v1'
          and right(api_path.request_path, length('/v1/responses')) = '/v1/responses'))$before$,
      'after_text',  $after$        or (endpoint.surface_id = 'xai_responses_sse_v1'
          and right(api_path.request_path, length('/v1/responses')) = '/v1/responses')
        or (endpoint.surface_id = 'cohere_chat_v2_sse_v1'
          and right(api_path.request_path, length('/v2/chat')) = '/v2/chat'))$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  '4f7fa49017337c167a149bbae7deed54ce6efa2452a9bd79f591241cb80aec3c',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')$before$,
      'after_text',  $after$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  '5fe4a1044439bf3e4f5440feac2e590dd0e19818b1343bb947b96fae004c16fb',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')$before$,
      'after_text',  $after$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure,
  '3a1570e7e611a3ff38b0ca27fccd8aecf90a59e5eb366ccc4492a0723897e50a',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$        when 'xai_responses_sse_v1' then 'noitra.xai.responses-sse.v1'
        else null end,$before$,
      'after_text',  $after$        when 'xai_responses_sse_v1' then 'noitra.xai.responses-sse.v1'
        when 'cohere_chat_v2_sse_v1' then 'noitra.cohere.chat-v2-sse.v1'
        else null end,$after$),
    jsonb_build_object(
      'before_text', $before$or v_runtime->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')$before$,
      'after_text',  $after$or v_runtime->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)'::regprocedure,
  '5adc18fe07236160825cdd8576af217b15e017194dc1e5c84ceba338b7b9ae6a',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')$before$,
      'after_text',  $after$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))$before$,
      'after_text',  $after$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))$after$)
  )
);

select private._noitra_apply_surface_patches_v1(
  'private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)'::regprocedure,
  '5f068d26587f06312686cfdfba494ff67aefa27788a5666e0aa6addbf51e15b5',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')$before$,
      'after_text',  $after$or v_profile->>'apiSurface' not in ('openai_chat_completions_sse_v1','fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$or v_profile->>'adapterRevision' not in ('noitra.openai.chat-completions-sse.v1','noitra.fireworks.chat-completions-sse.v1','noitra.anthropic.messages-sse.v1','noitra.xai.responses-sse.v1')$before$,
      'after_text',  $after$or v_profile->>'adapterRevision' not in ('noitra.openai.chat-completions-sse.v1','noitra.fireworks.chat-completions-sse.v1','noitra.anthropic.messages-sse.v1','noitra.xai.responses-sse.v1','noitra.cohere.chat-v2-sse.v1')$after$),
    jsonb_build_object(
      'before_text', $before$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1')$before$,
      'after_text',  $after$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1')
     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1')$after$),
    jsonb_build_object(
      'before_text', $before$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1') then$before$,
      'after_text',  $after$  or (v_profile->>'apiSurface' = 'xai_responses_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.xai.responses-sse.v1')
     or (v_profile->>'apiSurface' = 'cohere_chat_v2_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.cohere.chat-v2-sse.v1') then$after$),
    jsonb_build_object(
      'before_text', $before$  or (v_profile->>'apiSurface' in ('fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1')
        and v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken') then$before$,
      'after_text',  $after$  or (v_profile->>'apiSurface' in ('fireworks_chat_completions_sse_v1','anthropic_messages_sse_v1','xai_responses_sse_v1','cohere_chat_v2_sse_v1')
        and v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken') then$after$)
  )
);

drop function private._noitra_apply_surface_patches_v1(regprocedure,text,jsonb);
reset role;
commit;
