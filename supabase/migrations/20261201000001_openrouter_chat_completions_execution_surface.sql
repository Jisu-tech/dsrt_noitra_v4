-- Add the dedicated OpenRouter text Chat Completions surface to BYOK route,
-- send-permit, baseline, and tokenizer-calibration gates. Exact function
-- digests bind this patch to the inspected hosted migration head 26.
begin;

do $migration$
begin
  if current_setting('server_version_num')::integer / 10000 <> 17 then
    raise exception 'OPENROUTER_SURFACE_MIGRATION_POSTGRES_MAJOR_UNQUALIFIED' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('noitra_rpc_owner') is null then
    raise exception 'OPENROUTER_SURFACE_MIGRATION_RPC_OWNER_MISSING' using errcode = '55000';
  end if;
end
$migration$;

set local role noitra_rpc_owner;

create function private._noitra_apply_openrouter_surface_patches_v1(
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
    raise exception 'OPENROUTER_SURFACE_PATCH_INPUT_INVALID' using errcode = '55000';
  end if;
  v_definition := pg_catalog.pg_get_functiondef(p_target);
  if encode(extensions.digest(convert_to(v_definition,'UTF8'),'sha256'),'hex')
      is distinct from p_expected_definition_digest then
    raise exception 'OPENROUTER_SURFACE_PATCH_BASELINE_MISMATCH:%', p_target::text using errcode = '55000';
  end if;
  for v_patch in
    select item.value as patch, item.value->>'before_text' as before_text,
           item.value->>'after_text' as after_text
      from pg_catalog.jsonb_array_elements(p_patches) item(value)
  loop
    v_patch_no := v_patch_no + 1;
    if v_patch.before_text is null or v_patch.before_text = '' or v_patch.after_text is null then
      raise exception 'OPENROUTER_SURFACE_PATCH_ENTRY_INVALID:%', p_target::text using errcode = '55000';
    end if;
    v_expected_occurrences := coalesce((v_patch.patch->>'expected_occurrences')::integer, 1);
    v_occurrences := (length(v_definition) - length(replace(v_definition, v_patch.before_text, '')))
      / length(v_patch.before_text);
    if v_expected_occurrences < 1 or v_expected_occurrences > 8 or v_occurrences <> v_expected_occurrences then
      raise exception 'OPENROUTER_SURFACE_PATCH_ANCHOR_MISMATCH:%:patch:%:expected:%:observed:%',
        p_target::text, v_patch_no, v_expected_occurrences, v_occurrences using errcode = '55000';
    end if;
    v_definition := replace(v_definition, v_patch.before_text, v_patch.after_text);
  end loop;
  execute v_definition;
end
$function$;

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure,
  'fb654f94e56039299f86aec9a1688eb6785e4ed98235b3673b585388dfea71b4',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$before$,
    'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$after$))
);

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure,
  '3c3f04af6f42228d91b85b1ef7fc1ff49d7790b5f61608619582e020a6034c66',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.mistral.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'mistral_chat_completions_sse_v1')) then$before$,
    'after_text',  $after$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.mistral.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'mistral_chat_completions_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.openrouter.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'openrouter_chat_completions_sse_v1')) then$after$))
);

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure,
  'ecdc0739232285ba8dcc3519c9d7171e90781ee789c6de85e958f53856dd02c7',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$when 'mistral_chat_completions_sse_v1' then '/v1/chat/completions' end) as request_path$before$,
      'after_text',  $after$when 'mistral_chat_completions_sse_v1' then '/v1/chat/completions'
      when 'openrouter_chat_completions_sse_v1' then '/api/v1/chat/completions' end) as request_path$after$),
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1', 'mistral_chat_completions_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1', 'mistral_chat_completions_sse_v1', 'openrouter_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$        or (endpoint.surface_id = 'mistral_chat_completions_sse_v1'
          and right(api_path.request_path, length('/v1/chat/completions')) = '/v1/chat/completions'))$before$,
      'after_text',  $after$        or (endpoint.surface_id = 'mistral_chat_completions_sse_v1'
          and right(api_path.request_path, length('/v1/chat/completions')) = '/v1/chat/completions')
        or (endpoint.surface_id = 'openrouter_chat_completions_sse_v1'
          and api_path.request_path = '/api/v1/chat/completions'))$after$)
  )
);

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  '660f41b082efff62e6c0a9faf9e6d0dabbfbd6b7bf74dc928c9b4210b0ec5332',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  '3456161f674717a0e4be8ec3f7ca5632c822b543764d4596f9af27bc15526eb0',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure,
  '875c85698710771a0c72fc795d4058bf64bd6cf335817322aa333aab64d7d6c9',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$when 'mistral_chat_completions_sse_v1' then 'noitra.mistral.chat-completions-sse.v1'
        else null end,$before$,
      'after_text',  $after$when 'mistral_chat_completions_sse_v1' then 'noitra.mistral.chat-completions-sse.v1'
        when 'openrouter_chat_completions_sse_v1' then 'noitra.openrouter.chat-completions-sse.v1'
        else null end,$after$),
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$after$)
  )
);

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)'::regprocedure,
  'cc256498a006341031db3144745aed5b644928bec9404e6fad13e78bcc194fb8',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))$after$)
  )
);

select private._noitra_apply_openrouter_surface_patches_v1(
  'private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)'::regprocedure,
  '20657af24c58698832f0b554c26979fcbc526100294c803f5139e9c5336b5dd3',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1')$before$,
      'after_text',  $after$'cohere_chat_v2_sse_v1','mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$after$,
      'expected_occurrences', 2),
    jsonb_build_object(
      'before_text', $before$'noitra.cohere.chat-v2-sse.v1','noitra.mistral.chat-completions-sse.v1')$before$,
      'after_text',  $after$'noitra.cohere.chat-v2-sse.v1','noitra.mistral.chat-completions-sse.v1','noitra.openrouter.chat-completions-sse.v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1')$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
        and v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1')
      or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
         and v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1') then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'mistral_chat_completions_sse_v1'
          and v_profile->>'adapterRevision' <> 'noitra.mistral.chat-completions-sse.v1')
      or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
           and v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1') then$after$)
  )
);

drop function private._noitra_apply_openrouter_surface_patches_v1(regprocedure,text,jsonb);
reset role;
commit;
