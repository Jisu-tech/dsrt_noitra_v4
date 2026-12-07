-- Correct exact-key validation without a nonexistent PostgreSQL JSONB function.
-- Required-key and subtraction checks enforce the same closed key sets.
begin;
set local role noitra_rpc_owner;

create or replace function private.verify_future_classification_dispatch_proof_v1(
  p_workspace_id uuid,
  p_route_binding_id uuid,
  p_route_decision_id uuid,
  p_node_id text,
  p_request_proof jsonb,
  p_bound_node jsonb
)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  v_selection private.calibrated_route_selections_v2%rowtype;
  v_binding public.route_bindings%rowtype;
  v_proof jsonb;
  v_exact jsonb;
  v_authority jsonb;
  v_envelope jsonb;
  v_request_binding jsonb;
  v_future_bound jsonb;
  v_route_receipt jsonb;
  v_option_id text;
  v_selection_found boolean;
  v_binding_found boolean;
  v_rule_ids text[];
begin
  if p_workspace_id is null or p_route_binding_id is null or p_route_decision_id is null
     or p_node_id is null or p_request_proof is null or p_bound_node is null then
    return false;
  end if;
  v_proof := p_request_proof->'dataClassificationDispatchProof';
  if jsonb_typeof(v_proof) is distinct from 'object' then return false; end if;
  if v_proof ?& array['schemaVersion','assurance','requestPayloadDigest','routeBindingDigest','exactClassification','routeAuthority','digest'] is not true
     or v_proof - array['schemaVersion','assurance','requestPayloadDigest','routeBindingDigest','exactClassification','routeAuthority','digest']::text[] <> '{}'::jsonb
     or v_proof->>'schemaVersion' is distinct from '1'
     or v_proof->>'assurance' is distinct from 'exact_request_classified_within_route_authority'
     or v_proof->>'requestPayloadDigest' is distinct from p_request_proof->>'requestPayloadDigest'
     or v_proof->>'routeBindingDigest' is distinct from p_request_proof->>'routeBindingDigest' then
    return false;
  end if;
  if encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_proof - 'digest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_proof->>'digest' then
    return false;
  end if;
  v_exact := v_proof->'exactClassification';
  v_authority := v_proof->'routeAuthority';
  if jsonb_typeof(v_exact) is distinct from 'object' or jsonb_typeof(v_authority) is distinct from 'object' then
    return false;
  end if;
  if v_exact ?& array['schemaVersion','taxonomyRevision','taxonomyDigest','classifierRevision','contentDigest','requiredDataClasses','matchedRuleIds','dataClassificationDigest'] is not true
     or v_exact - array['schemaVersion','taxonomyRevision','taxonomyDigest','classifierRevision','contentDigest','requiredDataClasses','matchedRuleIds','dataClassificationDigest']::text[] <> '{}'::jsonb
     or v_authority ?& array['kind','futureInputBoundDigest','envelope'] is not true
     or v_authority - array['kind','futureInputBoundDigest','envelope']::text[] <> '{}'::jsonb
     or v_authority->>'kind' is distinct from 'future_upper_set'
     or v_exact->>'schemaVersion' is distinct from '1'
     or v_exact->>'taxonomyRevision' is distinct from 'noitra-data-taxonomy-v1'
     or v_exact->>'taxonomyDigest' is distinct from '4063218bc5a872c5ec9d2b2b02a656857992c98bf3ef74f0b24dd1d346caa728'
     or v_exact->>'classifierRevision' is distinct from 'noitra-provider-text-rules-v1'
     or v_exact->>'dataClassificationDigest' is distinct from p_request_proof->>'dataClassificationDigest'
     or v_exact->'requiredDataClasses' is distinct from p_request_proof->'requiredDataClasses'
     or not private.is_canonical_data_class_set_v1(v_exact->'requiredDataClasses')
     or coalesce(v_exact->>'contentDigest', '') !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_exact - 'dataClassificationDigest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_exact->>'dataClassificationDigest' then
    return false;
  end if;
  if jsonb_typeof(v_exact->'matchedRuleIds') is distinct from 'array' then return false; end if;
  if jsonb_array_length(v_exact->'matchedRuleIds') > 16
     or exists (select 1 from jsonb_array_elements(v_exact->'matchedRuleIds') rule(value)
       where jsonb_typeof(rule.value) is distinct from 'string'
          or rule.value #>> '{}' !~ '^[a-z][a-z0-9_]{0,63}$') then
    return false;
  end if;
  select coalesce(array_agg(rule.value order by rule.value collate "C"), '{}'::text[])
    into v_rule_ids from jsonb_array_elements_text(v_exact->'matchedRuleIds') rule(value);
  if v_exact->'matchedRuleIds' is distinct from to_jsonb(v_rule_ids) then return false; end if;
  v_envelope := v_authority->'envelope';
  if jsonb_typeof(v_envelope) is distinct from 'object' then return false; end if;
  if v_envelope ?& array['schemaVersion','assurance','futureInputBoundDigest','taxonomyRevision','taxonomyDigest','requiredDataClasses','digest'] is not true
     or v_envelope - array['schemaVersion','assurance','futureInputBoundDigest','taxonomyRevision','taxonomyDigest','requiredDataClasses','digest']::text[] <> '{}'::jsonb
     or v_envelope->>'schemaVersion' is distinct from '1'
     or v_envelope->>'assurance' is distinct from 'all_taxonomy_classes_possible'
     or v_envelope->>'taxonomyRevision' is distinct from v_exact->>'taxonomyRevision'
     or v_envelope->>'taxonomyDigest' is distinct from v_exact->>'taxonomyDigest'
     or v_authority->>'futureInputBoundDigest' is distinct from v_envelope->>'futureInputBoundDigest'
     or v_envelope->>'digest' is distinct from p_bound_node->>'dataClassificationDigest'
     or v_envelope->'requiredDataClasses' is distinct from p_bound_node->'requiredDataClasses'
     or v_envelope->'requiredDataClasses' is distinct from '["credential_material","financial_data","health_data","personal_data","security_sensitive","workspace_private"]'::jsonb
     or not private.is_canonical_data_class_set_v1(v_envelope->'requiredDataClasses')
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_envelope - 'digest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_envelope->>'digest'
     or exists (select 1 from jsonb_array_elements_text(v_exact->'requiredDataClasses') c(value)
       where not (v_envelope->'requiredDataClasses' ? c.value)
          or not (p_bound_node->'allowedDataClasses' ? c.value)) then
    return false;
  end if;

  select * into v_selection from private.calibrated_route_selections_v2 s
   where s.workspace_id = p_workspace_id and s.route_binding_id = p_route_binding_id
     and s.route_decision_id = p_route_decision_id;
  v_selection_found := found;
  select * into v_binding from public.route_bindings b
   where b.workspace_id = p_workspace_id and b.route_binding_id = p_route_binding_id
     and b.route_decision_id = p_route_decision_id;
  v_binding_found := found;
  if not v_selection_found
     or not v_binding_found
     or encode(extensions.digest(v_selection.canonical_search_input, 'sha256'), 'hex')
       is distinct from v_selection.calibrated_search_input_digest
     or v_proof->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or p_request_proof->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_selection.calibrated_search_input->'routeInput'->>'schemaVersion' is distinct from '1' then
    return false;
  end if;
  if v_selection.calibrated_decision->>'digest' is distinct from v_selection.calibrated_decision_digest
     or v_selection.calibrated_binding->'allocationBinding'->>'digest' is distinct from v_binding.binding_digest
     or (v_selection.calibrated_binding->'allocationBinding' - 'digest') is distinct from v_binding.binding_body then
    return false;
  end if;
  select assignment.value->>'optionId' into v_option_id
    from jsonb_array_elements(v_selection.calibrated_decision->'routeDecision'->'assignments') assignment(value)
   where assignment.value->>'nodeId' = p_node_id;
  if v_option_id is null then return false; end if;
  select item.value into v_request_binding
    from jsonb_array_elements(v_selection.calibrated_search_input->'requestBindings') item(value)
   where item.value->>'optionId' = v_option_id and item.value->>'nodeId' = p_node_id;
  select item.value->'bound' into v_future_bound
    from jsonb_array_elements(v_selection.calibrated_search_input->'routeInput'->'futureInputBounds') item(value)
   where item.value->>'nodeId' = p_node_id;
  select item.value->'receipt' into v_route_receipt
    from jsonb_array_elements(v_selection.calibrated_search_input->'routeInput'->'classificationReceipts') item(value)
   where item.value->>'nodeId' = p_node_id;
  if v_request_binding is null or v_future_bound is null or v_route_receipt is null
     or v_request_binding->>'futureInputBoundDigest' is distinct from v_authority->>'futureInputBoundDigest'
     or v_request_binding->>'routeBindingDigest' is distinct from v_binding.binding_digest
     or v_future_bound->>'digest' is distinct from v_authority->>'futureInputBoundDigest'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(v_future_bound - 'digest'), 'UTF8'), 'sha256'), 'hex')
       is distinct from v_future_bound->>'digest'
     or v_route_receipt is distinct from v_envelope
     or v_future_bound->>'taxonomyDigest' is distinct from v_envelope->>'taxonomyDigest'
     or v_future_bound->>'taxonomyRevision' is distinct from v_envelope->>'taxonomyRevision'
     or v_future_bound->'requiredDataClasses' is distinct from v_envelope->'requiredDataClasses' then
    return false;
  end if;
  return true;
end
$$;

create or replace function private.verify_future_input_token_fit_v1(
  p_workspace_id uuid, p_evidence jsonb, p_bound jsonb, p_request_binding jsonb,
  p_actual_proof jsonb, p_actual_evidence jsonb, p_actual_profile jsonb
)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  v_policy private.execution_token_fit_calibration_policies%rowtype;
  v_expected_upper numeric;
  v_expected_margin numeric;
  v_ids jsonb;
begin
  if p_workspace_id is null or jsonb_typeof(p_evidence) is distinct from 'object' then return false; end if;
  if jsonb_typeof(p_bound) is distinct from 'object'
     or jsonb_typeof(p_request_binding) is distinct from 'object'
     or jsonb_typeof(p_actual_proof) is distinct from 'object'
     or jsonb_typeof(p_actual_evidence) is distinct from 'object'
     or jsonb_typeof(p_actual_profile) is distinct from 'object' then
    return false;
  end if;
  if jsonb_typeof(p_evidence->'contributingObservationIds') is distinct from 'array' then return false; end if;
  if p_evidence ?& array['schemaVersion','assurance','futureInputBoundDigest','providerRequestByteCeiling','profileDigest','policyDigest','calibrationDigest','apiSurface','requestedModelId','deploymentRevisionId','routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityProfileDigest','localInputTokenCeiling','maximumObservedPositiveErrorTokens','maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds','newestObservationAtUtc','measuredAtUtc','validUntilUtc','digest'] is not true
     or p_evidence - array['schemaVersion','assurance','futureInputBoundDigest','providerRequestByteCeiling','profileDigest','policyDigest','calibrationDigest','apiSurface','requestedModelId','deploymentRevisionId','routeRevision','adapterRevision','serializerRevision','tokenizerRevision','modalityProfileDigest','localInputTokenCeiling','maximumObservedPositiveErrorTokens','maximumObservedPositiveErrorPpm','appliedSafetyMarginTokens','inputTokenUpperBound','maxInputTokens','reservedOutputTokens','maxOutputTokens','contextWindowTokens','sampleCount','contributingObservationIds','newestObservationAtUtc','measuredAtUtc','validUntilUtc','digest']::text[] <> '{}'::jsonb
     or p_evidence->>'schemaVersion' is distinct from '1'
     or p_evidence->>'assurance' is distinct from 'byte_ceiling_with_empirical_margin_not_guarantee'
     or p_evidence->>'digest' !~ '^[0-9a-f]{64}$'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(p_evidence - 'digest'), 'UTF8'), 'sha256'), 'hex') is distinct from p_evidence->>'digest'
     or jsonb_typeof(p_bound) is distinct from 'object'
     or encode(extensions.digest(convert_to(private.canonical_json_text_v1(p_bound - 'digest'), 'UTF8'), 'sha256'), 'hex') is distinct from p_bound->>'digest'
     or p_evidence->>'futureInputBoundDigest' is distinct from p_bound->>'digest'
     or p_request_binding->>'futureInputBoundDigest' is distinct from p_bound->>'digest'
     or p_evidence->>'providerRequestByteCeiling' is distinct from p_bound->>'maximumProviderRequestUtf8Bytes'
     or p_evidence->>'localInputTokenCeiling' is distinct from p_evidence->>'providerRequestByteCeiling'
     or p_evidence->>'profileDigest' is distinct from p_request_binding->>'profileDigest'
     or p_evidence->>'routeRevision' is distinct from p_request_binding->>'routeRevision'
     or p_evidence->>'adapterRevision' is distinct from p_request_binding->>'adapterRevision'
     or p_evidence->>'deploymentRevisionId' is distinct from p_request_binding->>'deploymentRevisionId'
     or p_evidence->>'profileDigest' is distinct from p_actual_proof->>'tokenCounterProfileDigest'
     or p_evidence->>'profileDigest' is distinct from p_actual_evidence->>'profileDigest'
     or p_evidence->>'policyDigest' is distinct from p_actual_evidence->>'policyDigest'
     or p_evidence->>'calibrationDigest' is distinct from p_actual_evidence->>'calibrationDigest'
     or p_evidence->>'apiSurface' is distinct from p_actual_profile->>'apiSurface'
     or p_evidence->>'requestedModelId' is distinct from p_actual_proof->>'requestedModelId'
     or p_evidence->>'deploymentRevisionId' is distinct from p_actual_proof->>'deploymentRevisionId'
     or p_evidence->>'routeRevision' is distinct from p_actual_proof->>'routeRevision'
     or p_evidence->>'adapterRevision' is distinct from p_actual_proof->>'adapterRevision'
     or p_evidence->>'serializerRevision' is distinct from p_actual_profile->>'serializerRevision'
     or p_evidence->>'tokenizerRevision' is distinct from p_actual_profile->>'tokenizerRevision'
     or p_evidence->>'modalityProfileDigest' is distinct from p_actual_profile->>'modalityProfileDigest'
     or p_actual_profile->'modalityKinds' is distinct from '["text"]'::jsonb
     or p_evidence->>'maxInputTokens' is distinct from p_actual_proof->>'maxInputTokens'
     or p_evidence->>'reservedOutputTokens' is distinct from p_actual_proof->>'reservedOutputTokens'
     or p_evidence->>'maxOutputTokens' is distinct from p_actual_proof->>'maxOutputTokens'
     or p_evidence->>'contextWindowTokens' is distinct from p_actual_proof->>'contextWindowTokens'
     or p_actual_proof->>'requestPayloadBytes' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_actual_proof->>'localInputTokenEstimate' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_actual_proof->>'inputTokenUpperBound' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'providerRequestByteCeiling' !~ '^[1-9][0-9]{0,6}$'
     or p_evidence->>'localInputTokenCeiling' !~ '^[1-9][0-9]{0,6}$'
     or (p_evidence->>'providerRequestByteCeiling')::numeric > 5242880
     or p_evidence->>'maximumObservedPositiveErrorTokens' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'maximumObservedPositiveErrorPpm' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'appliedSafetyMarginTokens' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'inputTokenUpperBound' !~ '^(0|[1-9][0-9]{0,9})$'
     or p_evidence->>'maxInputTokens' !~ '^[1-9][0-9]{0,9}$'
     or p_evidence->>'reservedOutputTokens' !~ '^[1-9][0-9]{0,9}$'
     or p_evidence->>'maxOutputTokens' !~ '^[1-9][0-9]{0,9}$'
     or p_evidence->>'contextWindowTokens' !~ '^[1-9][0-9]{0,9}$'
     or jsonb_array_length(p_evidence->'contributingObservationIds') < 8
     or jsonb_array_length(p_evidence->'contributingObservationIds') > 100000
     or p_evidence->>'sampleCount' !~ '^[1-9][0-9]{0,5}$'
     or (p_evidence->>'sampleCount')::integer < 8 or (p_evidence->>'sampleCount')::integer > 100000
     or jsonb_array_length(p_evidence->'contributingObservationIds') <> (p_evidence->>'sampleCount')::integer
     or exists (select 1 from jsonb_array_elements(p_evidence->'contributingObservationIds') id(value)
       where jsonb_typeof(id.value) is distinct from 'string'
          or id.value #>> '{}' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
    return false;
  end if;
  select coalesce(jsonb_agg(id.value order by id.value #>> '{}' collate "C"), '[]'::jsonb)
    into v_ids from jsonb_array_elements(p_evidence->'contributingObservationIds') id(value);
  if v_ids is distinct from p_evidence->'contributingObservationIds' then return false; end if;

  select * into v_policy from private.execution_token_fit_calibration_policies p
   where p.workspace_id = p_workspace_id and p.profile_digest = p_evidence->>'profileDigest'
     and p.policy_digest = p_evidence->>'policyDigest';
  if not found
     or p_evidence->'contributingObservationIds' is distinct from p_actual_evidence->'contributingObservationIds'
     or p_evidence->>'sampleCount' is distinct from p_actual_evidence->>'sampleCount'
     or p_evidence->>'maximumObservedPositiveErrorTokens' is distinct from p_actual_evidence->>'maximumObservedPositiveErrorTokens'
     or p_evidence->>'maximumObservedPositiveErrorPpm' is distinct from p_actual_evidence->>'maximumObservedPositiveErrorPpm'
     or p_evidence->>'newestObservationAtUtc' is distinct from p_actual_evidence->>'newestObservationAtUtc'
     or p_evidence->>'validUntilUtc' is distinct from p_actual_evidence->>'validUntilUtc'
     or (p_evidence->>'measuredAtUtc')::timestamptz > (p_actual_evidence->>'measuredAtUtc')::timestamptz
     or (p_evidence->>'newestObservationAtUtc')::timestamptz > (p_evidence->>'measuredAtUtc')::timestamptz
     or (p_evidence->>'measuredAtUtc')::timestamptz >= (p_evidence->>'validUntilUtc')::timestamptz then
    return false;
  end if;
  v_expected_margin := (v_policy.policy_body->>'safetyMarginTokens')::numeric
    + ceil((p_evidence->>'localInputTokenCeiling')::numeric
      * (v_policy.policy_body->>'safetyMarginPpm')::numeric / 1000000);
  v_expected_upper := (p_evidence->>'localInputTokenCeiling')::numeric
    + greatest((p_evidence->>'maximumObservedPositiveErrorTokens')::numeric,
      ceil((p_evidence->>'localInputTokenCeiling')::numeric
        * (p_evidence->>'maximumObservedPositiveErrorPpm')::numeric / 1000000))
    + v_expected_margin;
  return (p_evidence->>'appliedSafetyMarginTokens')::numeric = v_expected_margin
    and (p_evidence->>'inputTokenUpperBound')::numeric = v_expected_upper
    and v_expected_upper <= 2147483647
    and v_expected_upper <= (p_evidence->>'maxInputTokens')::numeric
    and (p_evidence->>'maxInputTokens')::numeric + (p_evidence->>'reservedOutputTokens')::numeric
      <= (p_evidence->>'contextWindowTokens')::numeric
    and v_expected_upper + (p_evidence->>'reservedOutputTokens')::numeric
      <= (p_evidence->>'contextWindowTokens')::numeric
    and (p_evidence->>'reservedOutputTokens')::numeric <= (p_evidence->>'maxOutputTokens')::numeric
    and (p_actual_proof->>'requestPayloadBytes')::numeric <= (p_evidence->>'providerRequestByteCeiling')::numeric
    and (p_actual_proof->>'localInputTokenEstimate')::numeric <= (p_evidence->>'localInputTokenCeiling')::numeric
    and (p_actual_proof->>'inputTokenUpperBound')::numeric <= v_expected_upper;
end
$$;

create or replace function private.import_reviewed_planning_catalog_v1(
  p_actor_id uuid,
  p_workspace_id uuid,
  p_bundle jsonb,
  p_reason_code text,
  p_confirmation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_catalog jsonb;
  v_manifest jsonb;
  v_recipe jsonb;
  v_step jsonb;
  v_template jsonb;
  v_schema jsonb;
  v_port jsonb;
  v_revision text;
  v_catalog_digest text;
  v_bundle_digest text;
  v_catalog_id uuid;
  v_recipe_id uuid;
  v_schema_id uuid;
  v_existing private.planning_catalog_import_reviews%rowtype;
  v_schema_count integer;
  v_recipe_count integer;
  v_step_count integer := 0;
  v_template_count integer := 0;
  v_ordinal bigint;
begin
  if p_actor_id is null or p_workspace_id is null or p_bundle is null
    or coalesce(p_reason_code, '') !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_confirmation <> 'I_REVIEWED_AND_APPROVE_THIS_CATALOG'
    or jsonb_typeof(p_bundle) <> 'object'
    or not (p_bundle ?& array['schemaVersion','catalog','schemas','recipes','approval'])
    or p_bundle - array['schemaVersion','catalog','schemas','recipes','approval']::text[] <> '{}'::jsonb
    or p_bundle->>'schemaVersion' <> '1'
    or jsonb_typeof(p_bundle->'schemas') <> 'array'
    or jsonb_typeof(p_bundle->'recipes') <> 'array'
    or jsonb_array_length(p_bundle->'schemas') > 512
    or jsonb_array_length(p_bundle->'recipes') not between 1 and 128
    or jsonb_typeof(p_bundle->'approval') <> 'object'
    or p_bundle->'approval'->>'state' <> 'not_approved'
    or octet_length(convert_to(p_bundle::text, 'UTF8')) > 2097152 then
    raise exception 'PLANNING_CATALOG_IMPORT_INVALID' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.memberships m join public.workspaces w on w.id = m.workspace_id
     where m.workspace_id = p_workspace_id and m.user_id = p_actor_id
       and m.role = 'owner' and m.state = 'active' and w.state = 'active'
  ) then
    raise exception 'PLANNING_CATALOG_REVIEW_FORBIDDEN' using errcode = 'P0001';
  end if;

  v_catalog := p_bundle->'catalog';
  v_manifest := v_catalog->'manifest';
  v_revision := v_catalog->>'revision';
  v_catalog_digest := v_catalog->>'digest';
  if jsonb_typeof(v_catalog) <> 'object' or jsonb_typeof(v_manifest) <> 'object'
    or coalesce(v_revision, '') = '' or length(v_revision) > 128
    or coalesce(v_catalog_digest, '') !~ '^[0-9a-f]{64}$'
    or v_catalog->>'manifestSchemaVersion' <> '1'
    or v_manifest->>'revision' <> v_revision
    or jsonb_typeof(v_manifest->'recipes') <> 'array'
    or v_manifest->'recipes' <> (
      select coalesce(jsonb_agg(entry.value->'recipeBody' order by entry.ordinality), '[]'::jsonb)
        from jsonb_array_elements(p_bundle->'recipes') with ordinality as entry(value, ordinality)
    )
    or octet_length(convert_to(v_catalog->>'canonicalBody', 'UTF8')) not between 1 and 65536
    or (v_catalog->>'canonicalBody')::jsonb <> v_manifest
    or encode(extensions.digest(convert_to(v_catalog->>'canonicalBody', 'UTF8'), 'sha256'), 'hex') <> v_catalog_digest
    or coalesce(v_catalog->>'sizeBytes', '') !~ '^[0-9]+$'
    or (v_catalog->>'sizeBytes')::integer <> octet_length(convert_to(v_catalog->>'canonicalBody', 'UTF8')) then
    raise exception 'PLANNING_CATALOG_MANIFEST_INVALID' using errcode = 'P0001';
  end if;

  v_bundle_digest := encode(extensions.digest(convert_to(p_bundle::text, 'UTF8'), 'sha256'), 'hex');
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('noitra:planning-catalog:' || v_revision, 0));
  select * into v_existing from private.planning_catalog_import_reviews r
   where r.catalog_revision = v_revision for share;
  if found then
    if v_existing.catalog_digest <> v_catalog_digest or v_existing.bundle_digest <> v_bundle_digest then
      raise exception 'PLANNING_CATALOG_REVISION_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion', 1, 'status', 'already_imported',
      'catalogRevision', v_revision, 'catalogRevisionId', v_existing.catalog_revision_id,
      'catalogDigest', v_catalog_digest, 'bundleDigest', v_bundle_digest,
      'reviewEventId', v_existing.import_review_id, 'activated', false);
  end if;
  if exists(select 1 from private.planning_catalog_revisions c where c.revision = v_revision) then
    raise exception 'PLANNING_CATALOG_REVISION_CONFLICT' using errcode = 'P0001';
  end if;

  v_schema_count := jsonb_array_length(p_bundle->'schemas');
  v_recipe_count := jsonb_array_length(p_bundle->'recipes');
  if (select count(distinct s.value->>'schemaRef') from jsonb_array_elements(p_bundle->'schemas') s(value)) <> v_schema_count
    or exists(select 1 from jsonb_array_elements(p_bundle->'schemas') s(value)
       where jsonb_typeof(s.value) <> 'object' or s.value->>'approvalState' <> 'not_approved'
         or coalesce(s.value->>'schemaRef','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
         or coalesce(s.value->>'revision','') = '' or length(s.value->>'revision') > 128
         or jsonb_typeof(s.value->'schemaBody') <> 'object'
         or coalesce(s.value->>'digest','') !~ '^[0-9a-f]{64}$'
         or coalesce(s.value->>'canonicalBody','') = ''
         or octet_length(convert_to(s.value->>'canonicalBody','UTF8')) > 32768
         or (s.value->>'canonicalBody')::jsonb <> s.value->'schemaBody'
         or encode(extensions.digest(convert_to(s.value->>'canonicalBody','UTF8'),'sha256'),'hex') <> s.value->>'digest'
         or coalesce(s.value->>'sizeBytes','') !~ '^[0-9]+$'
         or (s.value->>'sizeBytes')::integer <> octet_length(convert_to(s.value->>'canonicalBody','UTF8'))) then
    raise exception 'PLANNING_CATALOG_SCHEMA_INVALID' using errcode = 'P0001';
  end if;

  insert into private.planning_catalog_revisions(revision, digest, manifest_schema_version, manifest, canonical_body)
  values (v_revision, v_catalog_digest, 1, v_manifest, convert_to(v_catalog->>'canonicalBody', 'UTF8'))
  returning catalog_revision_id into v_catalog_id;

  for v_schema in select value from jsonb_array_elements(p_bundle->'schemas') loop
    insert into private.planning_schema_revisions(schema_ref, revision, digest, schema_body, canonical_body, approval_state)
    values (v_schema->>'schemaRef', v_schema->>'revision', v_schema->>'digest', v_schema->'schemaBody',
      convert_to(v_schema->>'canonicalBody', 'UTF8'), 'approved');
  end loop;

  for v_recipe, v_ordinal in
    select value, ordinality from jsonb_array_elements(p_bundle->'recipes') with ordinality
  loop
    if jsonb_typeof(v_recipe) <> 'object' or v_recipe->>'approvalState' <> 'not_approved'
      or v_recipe->>'recipeId' <> v_recipe->'recipeBody'->>'id'
      or v_recipe->>'revision' <> v_recipe->'recipeBody'->>'revision'
      or jsonb_typeof(v_recipe->'recipeBody') <> 'object'
      or coalesce(v_recipe->>'digest','') !~ '^[0-9a-f]{64}$'
      or coalesce(v_recipe->>'canonicalBody','') = ''
      or octet_length(convert_to(v_recipe->>'canonicalBody','UTF8')) > 65536
      or (v_recipe->>'canonicalBody')::jsonb <> v_recipe->'recipeBody'
      or encode(extensions.digest(convert_to(v_recipe->>'canonicalBody','UTF8'),'sha256'),'hex') <> v_recipe->>'digest'
      or coalesce(v_recipe->>'sizeBytes','') !~ '^[0-9]+$'
      or (v_recipe->>'sizeBytes')::integer <> octet_length(convert_to(v_recipe->>'canonicalBody','UTF8'))
      or jsonb_typeof(v_recipe->'steps') <> 'array'
      or jsonb_array_length(v_recipe->'steps') not between 1 and 16
      or jsonb_typeof(v_recipe->'templates') <> 'array'
      or jsonb_array_length(v_recipe->'templates') > 6 then
      raise exception 'PLANNING_CATALOG_RECIPE_INVALID' using errcode = 'P0001';
    end if;
    if (select coalesce(jsonb_agg(item.value->'stepBody' order by item.ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_recipe->'steps') with ordinality as item(value, ordinality))
         <> v_recipe->'recipeBody'->'steps'
      or (select coalesce(jsonb_agg(item.value->'templateBody' order by item.ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_recipe->'templates') with ordinality as item(value, ordinality))
         <> coalesce(v_recipe->'recipeBody'->'templates', '[]'::jsonb) then
      raise exception 'PLANNING_CATALOG_RECIPE_PROJECTION_MISMATCH' using errcode = 'P0001';
    end if;

    insert into private.planning_recipe_revisions(catalog_revision_id, recipe_id, revision, digest,
      approval_state, recipe_body, canonical_body)
    values (v_catalog_id, v_recipe->>'recipeId', v_recipe->>'revision', v_recipe->>'digest', 'approved',
      v_recipe->'recipeBody', convert_to(v_recipe->>'canonicalBody', 'UTF8'))
    returning recipe_revision_id into v_recipe_id;

    for v_step in select value from jsonb_array_elements(v_recipe->'steps') loop
      if jsonb_typeof(v_step) <> 'object' or v_step->>'stepRef' <> v_step->'stepBody'->>'id'
        or v_step->>'stepKind' <> v_step->'stepBody'->>'kind'
        or jsonb_typeof(v_step->'stepBody') <> 'object'
        or coalesce(v_step->>'stepDigest','') !~ '^[0-9a-f]{64}$'
        or coalesce(v_step->>'canonicalBody','') = ''
        or octet_length(convert_to(v_step->>'canonicalBody','UTF8')) > 16384
        or (v_step->>'canonicalBody')::jsonb <> v_step->'stepBody'
        or encode(extensions.digest(convert_to(v_step->>'canonicalBody','UTF8'),'sha256'),'hex') <> v_step->>'stepDigest'
        or v_step->'outputSchemaRefs' <> v_step->'stepBody'->'outputSchemaRefs'
        or jsonb_typeof(v_step->'outputPorts') <> 'array' then
        raise exception 'PLANNING_CATALOG_STEP_INVALID' using errcode = 'P0001';
      end if;
      if (select coalesce(jsonb_agg(mapping.body order by mapping.port), '[]'::jsonb)
            from (
              select distinct output.value->>'port' as port,
                jsonb_build_object('port', output.value->>'port', 'schemaRef', output.value->>'schemaRef') as body
                from jsonb_array_elements(coalesce(v_recipe->'recipeBody'->'templates', '[]'::jsonb)) template(value)
                cross join lateral jsonb_array_elements(template.value->'nodes') node(value)
                cross join lateral jsonb_array_elements(node.value->'outputs') output(value)
               where node.value->>'stepId' = v_step->>'stepRef'
            ) mapping) <> v_step->'outputPorts' then
        raise exception 'PLANNING_CATALOG_STEP_PORT_PROJECTION_MISMATCH' using errcode = 'P0001';
      end if;
      insert into private.planning_recipe_step_revisions(recipe_revision_id, step_ref, step_kind,
        schema_revision_id, step_digest, step_body, canonical_body)
      values (v_recipe_id, v_step->>'stepRef', v_step->>'stepKind', null,
        v_step->>'stepDigest', v_step->'stepBody', convert_to(v_step->>'canonicalBody', 'UTF8'));
      v_step_count := v_step_count + 1;

      for v_port in select value from jsonb_array_elements(v_step->'outputPorts') loop
        if jsonb_typeof(v_port) <> 'object'
          or not (v_step->'outputSchemaRefs' ? (v_port->>'schemaRef'))
          or not exists(select 1 from private.planning_schema_revisions s
            where s.schema_ref = v_port->>'schemaRef'
            and s.revision = (select declared_schema.value->>'revision'
              from jsonb_array_elements(p_bundle->'schemas') declared_schema(value)
             where declared_schema.value->>'schemaRef' = v_port->>'schemaRef')) then
          raise exception 'PLANNING_CATALOG_OUTPUT_SCHEMA_INVALID' using errcode = 'P0001';
        end if;
        select s.schema_revision_id into v_schema_id from private.planning_schema_revisions s
         where s.schema_ref = v_port->>'schemaRef'
           and s.revision = (select declared_schema.value->>'revision'
             from jsonb_array_elements(p_bundle->'schemas') declared_schema(value)
            where declared_schema.value->>'schemaRef' = v_port->>'schemaRef');
        insert into private.planning_recipe_step_output_schemas(recipe_revision_id, step_ref, port, schema_revision_id)
        values (v_recipe_id, v_step->>'stepRef', v_port->>'port', v_schema_id);
      end loop;
    end loop;

    for v_template in select value from jsonb_array_elements(v_recipe->'templates') loop
      if jsonb_typeof(v_template) <> 'object' or v_template->>'approvalState' <> 'not_approved'
        or v_template->>'templateId' <> v_template->'templateBody'->>'id'
        or v_template->>'revision' <> v_template->'templateBody'->>'revision'
        or jsonb_typeof(v_template->'templateBody') <> 'object'
        or coalesce(v_template->>'digest','') !~ '^[0-9a-f]{64}$'
        or coalesce(v_template->>'canonicalBody','') = ''
        or octet_length(convert_to(v_template->>'canonicalBody','UTF8')) > 65536
        or (v_template->>'canonicalBody')::jsonb <> v_template->'templateBody'
        or encode(extensions.digest(convert_to(v_template->>'canonicalBody','UTF8'),'sha256'),'hex') <> v_template->>'digest'
        or coalesce(v_template->>'sizeBytes','') !~ '^[0-9]+$'
        or (v_template->>'sizeBytes')::integer <> octet_length(convert_to(v_template->>'canonicalBody','UTF8')) then
        raise exception 'PLANNING_CATALOG_TEMPLATE_INVALID' using errcode = 'P0001';
      end if;
      insert into private.planning_template_revisions(catalog_revision_id, template_id, revision, digest,
        approval_state, template_body, canonical_body)
      values (v_catalog_id, v_template->>'templateId', v_template->>'revision', v_template->>'digest', 'approved',
        v_template->'templateBody', convert_to(v_template->>'canonicalBody', 'UTF8'));
      v_template_count := v_template_count + 1;
    end loop;
  end loop;

  insert into private.planning_catalog_import_reviews(catalog_revision_id, catalog_revision, catalog_digest,
    bundle_digest, actor_id, workspace_id, reason_code, imported_schema_count, imported_recipe_count,
    imported_step_count, imported_template_count)
  values (v_catalog_id, v_revision, v_catalog_digest, v_bundle_digest, p_actor_id, p_workspace_id,
    p_reason_code, v_schema_count, v_recipe_count, v_step_count, v_template_count)
  returning import_review_id into v_schema_id;

  return jsonb_build_object('schemaVersion', 1, 'status', 'imported', 'catalogRevision', v_revision,
    'catalogRevisionId', v_catalog_id, 'catalogDigest', v_catalog_digest, 'bundleDigest', v_bundle_digest,
    'reviewEventId', v_schema_id, 'schemaCount', v_schema_count, 'recipeCount', v_recipe_count,
    'stepCount', v_step_count, 'templateCount', v_template_count, 'activated', false);
end
$$;

commit;

