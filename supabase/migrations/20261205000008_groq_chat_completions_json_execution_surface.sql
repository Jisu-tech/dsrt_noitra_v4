-- Add the bounded Groq Chat Completions JSON surface to exact BYOK route and
-- send-permit gates. This does not approve a model or open the global send gate.
begin;

do $migration$
begin
  if current_setting('server_version_num')::integer / 10000 <> 17 then
    raise exception 'GROQ_JSON_SURFACE_POSTGRES_MAJOR_UNQUALIFIED' using errcode = '55000';
  end if;
  if pg_catalog.to_regrole('noitra_rpc_owner') is null then
    raise exception 'GROQ_JSON_SURFACE_RPC_OWNER_MISSING' using errcode = '55000';
  end if;
end
$migration$;

set local role noitra_rpc_owner;

create function private._noitra_apply_groq_json_surface_patches_v1(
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
    raise exception 'GROQ_JSON_SURFACE_PATCH_INPUT_INVALID' using errcode = '55000';
  end if;
  v_definition := pg_catalog.pg_get_functiondef(p_target);
  if encode(extensions.digest(convert_to(v_definition,'UTF8'),'sha256'),'hex')
      is distinct from p_expected_definition_digest then
    raise exception 'GROQ_JSON_SURFACE_PATCH_BASELINE_MISMATCH:%', p_target::text using errcode = '55000';
  end if;
  for v_patch in
    select item.value as patch, item.value->>'before_text' as before_text,
           item.value->>'after_text' as after_text
      from pg_catalog.jsonb_array_elements(p_patches) item(value)
  loop
    v_patch_no := v_patch_no + 1;
    if v_patch.before_text is null or v_patch.before_text = '' or v_patch.after_text is null then
      raise exception 'GROQ_JSON_SURFACE_PATCH_ENTRY_INVALID:%', p_target::text using errcode = '55000';
    end if;
    v_expected_occurrences := coalesce((v_patch.patch->>'expected_occurrences')::integer, 1);
    v_occurrences := (length(v_definition) - length(replace(v_definition, v_patch.before_text, '')))
      / length(v_patch.before_text);
    if v_expected_occurrences < 1 or v_expected_occurrences > 8 or v_occurrences <> v_expected_occurrences then
      raise exception 'GROQ_JSON_SURFACE_PATCH_ANCHOR_MISMATCH:%:patch:%:expected:%:observed:%',
        p_target::text, v_patch_no, v_expected_occurrences, v_occurrences using errcode = '55000';
    end if;
    v_definition := replace(v_definition, v_patch.before_text, v_patch.after_text);
  end loop;
  execute v_definition;
end
$function$;

select private._noitra_apply_groq_json_surface_patches_v1(
  'private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure,
  '173a2015586cbf0ef953c6825e7a3b5188a71f6198cec2b9c087a9d040e3b27a',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$before$,
    'after_text',  $after$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1','groq_chat_completions_json_v1')$after$))
);

select private._noitra_apply_groq_json_surface_patches_v1(
  'private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure,
  '23636c90bf5d8bada77e4a596c84df061d4a02f064927735fb784ab683a17fba',
  jsonb_build_array(jsonb_build_object(
    'before_text', $before$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.openrouter.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'openrouter_chat_completions_sse_v1')) then$before$,
    'after_text',  $after$       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.openrouter.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'openrouter_chat_completions_sse_v1')
       or (v_fit.request_proof_body->>'adapterRevision' = 'noitra.groq.chat-completions-json.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'groq_chat_completions_json_v1')) then$after$))
);

select private._noitra_apply_groq_json_surface_patches_v1(
  'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure,
  '105870fef67366c995af1a8b20821cca4faa26645c84c6591cdc6280f1406543',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$when 'openrouter_chat_completions_sse_v1' then '/api/v1/chat/completions' end) as request_path$before$,
      'after_text',  $after$when 'openrouter_chat_completions_sse_v1' then '/api/v1/chat/completions'
      when 'groq_chat_completions_json_v1' then '/openai/v1/chat/completions' end) as request_path$after$),
    jsonb_build_object(
      'before_text', $before$'mistral_chat_completions_sse_v1', 'openrouter_chat_completions_sse_v1')$before$,
      'after_text',  $after$'mistral_chat_completions_sse_v1', 'openrouter_chat_completions_sse_v1', 'groq_chat_completions_json_v1')$after$),
    jsonb_build_object(
      'before_text', $before$        or (endpoint.surface_id = 'openrouter_chat_completions_sse_v1'
          and api_path.request_path = '/api/v1/chat/completions'))$before$,
      'after_text',  $after$        or (endpoint.surface_id = 'openrouter_chat_completions_sse_v1'
          and api_path.request_path = '/api/v1/chat/completions')
        or (endpoint.surface_id = 'groq_chat_completions_json_v1'
          and api_path.request_path = '/openai/v1/chat/completions'))$after$)
  )
);

select private._noitra_apply_groq_json_surface_patches_v1(
  'private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  'f8e7a58a227eb085616d5f97db9cd007d507f9993e796bb4fde4cc1a5a4f5a00',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$before$,
      'after_text',  $after$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1','groq_chat_completions_json_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'groq_chat_completions_json_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.groq.chat-completions-json.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_groq_json_surface_patches_v1(
  'private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)'::regprocedure,
  '03d2b76ded3e957c14bf26e51c37048153f43887f9178c69a7db6e1733e02b11',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$before$,
      'after_text',  $after$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1','groq_chat_completions_json_v1')$after$),
    jsonb_build_object(
      'before_text', $before$     or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$before$,
      'after_text',  $after$     or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken'))
     or (v_profile->>'apiSurface' = 'groq_chat_completions_json_v1'
       and (v_profile->>'adapterRevision' <> 'noitra.groq.chat-completions-json.v1'
         or v_profile->>'tokenizerRevision' <> 'tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken')) then$after$)
  )
);

select private._noitra_apply_groq_json_surface_patches_v1(
  'private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure,
  'd31cbd553d36d79ad60a139755f71926bbbf99afe91bde62fb8ac7982c7220ca',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$        when 'openrouter_chat_completions_sse_v1' then 'noitra.openrouter.chat-completions-sse.v1'
        else null end,$before$,
      'after_text',  $after$        when 'openrouter_chat_completions_sse_v1' then 'noitra.openrouter.chat-completions-sse.v1'
        when 'groq_chat_completions_json_v1' then 'noitra.groq.chat-completions-json.v1'
        else null end,$after$),
    jsonb_build_object(
      'before_text', $before$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$before$,
      'after_text',  $after$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1','groq_chat_completions_json_v1')$after$)
  )
);

select private._noitra_apply_groq_json_surface_patches_v1(
  'private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)'::regprocedure,
  'bc44496afe393d918db708b9346afc625dad93c57128f61da05ca42e66a1a69d',
  jsonb_build_array(
    jsonb_build_object(
      'before_text', $before$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1')$before$,
      'after_text',  $after$'mistral_chat_completions_sse_v1','openrouter_chat_completions_sse_v1','groq_chat_completions_json_v1')$after$,
      'expected_occurrences', 2),
    jsonb_build_object(
      'before_text', $before$'noitra.mistral.chat-completions-sse.v1','noitra.openrouter.chat-completions-sse.v1')$before$,
      'after_text',  $after$'noitra.mistral.chat-completions-sse.v1','noitra.openrouter.chat-completions-sse.v1','noitra.groq.chat-completions-json.v1')$after$),
    jsonb_build_object(
      'before_text', $before$      or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
         and v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1')$before$,
      'after_text',  $after$      or (v_profile->>'apiSurface' = 'openrouter_chat_completions_sse_v1'
         and v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1')
      or (v_profile->>'apiSurface' = 'groq_chat_completions_json_v1'
         and v_profile->>'adapterRevision' <> 'noitra.groq.chat-completions-json.v1')$after$),
    jsonb_build_object(
      'before_text', $before$           and v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1') then$before$,
      'after_text',  $after$           and v_profile->>'adapterRevision' <> 'noitra.openrouter.chat-completions-sse.v1')
      or (v_profile->>'apiSurface' = 'groq_chat_completions_json_v1'
           and v_profile->>'adapterRevision' <> 'noitra.groq.chat-completions-json.v1') then$after$)
  )
);

do $postcheck$
begin
  if encode(extensions.digest(convert_to(pg_catalog.pg_get_functiondef(
        'private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure), 'UTF8'), 'sha256'), 'hex')
      = '23636c90bf5d8bada77e4a596c84df061d4a02f064927735fb784ab683a17fba'
     or pg_catalog.pg_get_functiondef('private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure)
        not like '%noitra.groq.chat-completions-json.v1%'
     or pg_catalog.pg_get_functiondef('private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure)
        not like '%/openai/v1/chat/completions%'
     or pg_catalog.pg_get_functiondef('private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)'::regprocedure)
        not like '%noitra.groq.chat-completions-json.v1%' then
    raise exception 'GROQ_JSON_SURFACE_POSTCHECK_FAILED' using errcode = '55000';
  end if;
end
$postcheck$;

drop function private._noitra_apply_groq_json_surface_patches_v1(regprocedure,text,jsonb);
reset role;
commit;
