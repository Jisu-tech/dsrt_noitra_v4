-- Persist calibrated V2 route evidence beside the immutable V1 allocation.
-- This is an authored migration and must follow the qualified prior chain.
begin;

grant select on public.route_decisions, public.route_bindings to noitra_rpc_owner;
grant references on public.route_decisions, public.route_bindings to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.persist_route_selection(uuid,uuid,uuid,bigint,jsonb,jsonb) to noitra_rpc_owner;

create table private.calibrated_route_selections_v2 (
  workspace_id uuid not null,
  route_decision_id uuid not null,
  route_binding_id uuid,
  calibrated_search_input jsonb not null check (jsonb_typeof(calibrated_search_input) = 'object'
    and octet_length(convert_to(calibrated_search_input::text,'UTF8')) <= 1048576),
  canonical_search_input bytea not null check (octet_length(canonical_search_input) between 1 and 1048576),
  calibrated_search_input_digest text not null check (calibrated_search_input_digest ~ '^[0-9a-f]{64}$'),
  calibrated_decision jsonb not null check (jsonb_typeof(calibrated_decision) = 'object'
    and octet_length(convert_to(calibrated_decision::text,'UTF8')) <= 262144),
  canonical_decision bytea not null check (octet_length(canonical_decision) between 1 and 262144),
  calibrated_decision_digest text not null check (calibrated_decision_digest ~ '^[0-9a-f]{64}$'),
  canonical_decision_digest_body bytea not null check (octet_length(canonical_decision_digest_body) between 1 and 262144),
  calibrated_binding jsonb not null check (jsonb_typeof(calibrated_binding) in ('object','null')
    and octet_length(convert_to(calibrated_binding::text,'UTF8')) <= 131072),
  canonical_binding bytea not null check (octet_length(canonical_binding) between 1 and 131072),
  canonical_binding_digest_body bytea not null check (octet_length(canonical_binding_digest_body) between 1 and 131072),
  calibrated_binding_digest text not null check (calibrated_binding_digest ~ '^[0-9a-f]{64}$'),
  token_fit_evidence_digests text[] not null check (cardinality(token_fit_evidence_digests) <= 1024
    and array_position(token_fit_evidence_digests,null) is null),
  cost_envelope_digests text[] not null check (cardinality(cost_envelope_digests) <= 1024
    and array_position(cost_envelope_digests,null) is null),
  package_digest text not null check (package_digest ~ '^[0-9a-f]{64}$'),
  canonical_package_digest_body bytea not null check (octet_length(canonical_package_digest_body) between 1 and 1048576),
  worker_id uuid not null,
  lease_fence bigint not null check (lease_fence > 0),
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id,route_decision_id),
  unique (workspace_id,route_binding_id),
  foreign key (workspace_id,route_decision_id)
    references public.route_decisions(workspace_id,route_decision_id) on delete restrict,
  foreign key (workspace_id,route_binding_id)
    references public.route_bindings(workspace_id,route_binding_id) on delete restrict,
  check (convert_from(canonical_search_input,'UTF8')::jsonb = calibrated_search_input),
  check (encode(extensions.digest(canonical_search_input,'sha256'),'hex') = calibrated_search_input_digest),
  check (convert_from(canonical_decision,'UTF8')::jsonb = calibrated_decision),
  check (convert_from(canonical_decision_digest_body,'UTF8')::jsonb = calibrated_decision - 'digest'),
  check (encode(extensions.digest(canonical_decision_digest_body,'sha256'),'hex') = calibrated_decision_digest),
  check (convert_from(canonical_binding,'UTF8')::jsonb = calibrated_binding),
  check (calibrated_binding is distinct from 'null'::jsonb
      or convert_from(canonical_binding_digest_body,'UTF8')::jsonb = jsonb_build_object(
        'schemaVersion',2,'routeDecisionDigest',calibrated_decision_digest,'binding',null)),
  check (calibrated_binding is distinct from 'null'::jsonb
      or encode(extensions.digest(canonical_binding_digest_body,'sha256'),'hex') = calibrated_binding_digest),
  check (encode(extensions.digest(canonical_package_digest_body,'sha256'),'hex') = package_digest),
  check (calibrated_decision->>'schemaVersion' = '2'
    and calibrated_decision->>'inputDigest' = calibrated_search_input_digest
    and calibrated_decision->>'digest' = calibrated_decision_digest
    and calibrated_search_input->>'schemaVersion' = '2'
    and calibrated_search_input->>'digest' is null),
  check ((calibrated_decision->'routeDecision'->>'status' = 'blocked'
      and route_binding_id is null and calibrated_binding = 'null'::jsonb)
    or (calibrated_decision->'routeDecision'->>'status' in ('selected','selected_approximate')
      and route_binding_id is not null and calibrated_binding->>'schemaVersion' = '2'
      and calibrated_binding->>'calibratedRouteDecisionDigest' = calibrated_decision_digest
      and calibrated_binding->>'digest' = calibrated_binding_digest
      and encode(extensions.digest(canonical_binding_digest_body,'sha256'),'hex') = calibrated_binding_digest
      and calibrated_binding->'allocationBinding' is not null))
);
create trigger calibrated_route_selections_v2_append_only
  before update or delete on private.calibrated_route_selections_v2
  for each row execute function private.reject_append_only_change();
alter table private.calibrated_route_selections_v2 enable row level security;
revoke all on private.calibrated_route_selections_v2
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant select,insert on private.calibrated_route_selections_v2 to noitra_rpc_owner;

create function private.persist_calibrated_route_selection_v2(
  p_worker uuid,p_workspace_id uuid,p_routing_job_id uuid,p_fence bigint,p_command jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_base jsonb;
  v_decision_cmd jsonb;
  v_binding_cmd jsonb;
  v_input jsonb;
  v_decision jsonb;
  v_binding jsonb;
  v_input_bytes bytea;
  v_decision_bytes bytea;
  v_binding_bytes bytea;
  v_decision_digest_body_bytes bytea;
  v_binding_digest_body_bytes bytea;
  v_package_digest_body_bytes bytea;
  v_result jsonb;
  v_route_decision_id uuid;
  v_route_binding_id uuid;
  v_token_digests text[];
  v_cost_digests text[];
  v_prior private.calibrated_route_selections_v2%rowtype;
begin
  if p_worker is null or p_workspace_id is null or p_routing_job_id is null or p_fence is null or p_fence < 1
     or jsonb_typeof(p_command) is distinct from 'object' or p_command->>'schemaVersion' is distinct from '2'
     or coalesce(p_command->>'digest','') !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_command->'baseSelection') is distinct from 'object'
     or jsonb_typeof(p_command->'canonicalCalibratedSearchInputBase64') is distinct from 'string'
     or jsonb_typeof(p_command->'canonicalCalibratedDecisionBase64') is distinct from 'string'
     or jsonb_typeof(p_command->'canonicalCalibratedDecisionBodyBase64') is distinct from 'string'
     or jsonb_typeof(p_command->'canonicalCalibratedBindingBase64') is distinct from 'string'
     or jsonb_typeof(p_command->'canonicalCalibratedBindingDigestBodyBase64') is distinct from 'string'
     or jsonb_typeof(p_command->'canonicalPackageBodyBase64') is distinct from 'string' then
    raise exception 'INVALID_CALIBRATED_ROUTE_SELECTION_V2' using errcode = 'P0001';
  end if;

  v_base := p_command->'baseSelection';
  v_decision_cmd := v_base->'decision';
  v_binding_cmd := v_base->'binding';
  v_input_bytes := decode(p_command->>'canonicalCalibratedSearchInputBase64','base64');
  v_decision_bytes := decode(p_command->>'canonicalCalibratedDecisionBase64','base64');
  v_binding_bytes := decode(p_command->>'canonicalCalibratedBindingBase64','base64');
  v_decision_digest_body_bytes := decode(p_command->>'canonicalCalibratedDecisionBodyBase64','base64');
  v_binding_digest_body_bytes := decode(p_command->>'canonicalCalibratedBindingDigestBodyBase64','base64');
  v_package_digest_body_bytes := decode(p_command->>'canonicalPackageBodyBase64','base64');
  v_input := convert_from(v_input_bytes,'UTF8')::jsonb;
  v_decision := convert_from(v_decision_bytes,'UTF8')::jsonb;
  v_binding := convert_from(v_binding_bytes,'UTF8')::jsonb;

  if jsonb_typeof(v_input) is distinct from 'object' or v_input->>'schemaVersion' is distinct from '2'
     or jsonb_typeof(v_input->'tokenFitEvidence') is distinct from 'array'
     or jsonb_typeof(v_input->'costEnvelopes') is distinct from 'array'
     or jsonb_typeof(v_decision->'tokenFitEvidenceDigests') is distinct from 'array'
     or jsonb_typeof(v_decision->'costEnvelopeDigests') is distinct from 'array'
     or jsonb_typeof(v_decision) is distinct from 'object' or v_decision->>'schemaVersion' is distinct from '2'
     or v_decision->>'inputDigest' is distinct from p_command->>'calibratedSearchInputDigest'
     or encode(extensions.digest(v_input_bytes,'sha256'),'hex') is distinct from p_command->>'calibratedSearchInputDigest'
     or convert_from(v_decision_digest_body_bytes,'UTF8')::jsonb is distinct from v_decision - 'digest'
     or encode(extensions.digest(v_decision_digest_body_bytes,'sha256'),'hex') is distinct from p_command->>'calibratedRouteDecisionDigest'
     or v_decision->>'digest' is distinct from p_command->>'calibratedRouteDecisionDigest'
     or v_decision->'routeInput' is distinct from v_decision_cmd->'decisionInput'
     or v_decision->'routeDecision' is distinct from v_decision_cmd->'decisionBody'
     or convert_from(v_package_digest_body_bytes,'UTF8')::jsonb is distinct from p_command - 'digest' - 'canonicalPackageBodyBase64'
     or encode(extensions.digest(v_package_digest_body_bytes,'sha256'),'hex') is distinct from p_command->>'digest' then
    raise exception 'CALIBRATED_ROUTE_RECEIPT_PIN_MISMATCH' using errcode = 'P0001';
  end if;

  select coalesce(array_agg(e.value->>'digest' order by e.value->>'digest'),'{}') into v_token_digests
    from jsonb_array_elements(v_input->'tokenFitEvidence') e(value);
  select coalesce(array_agg(e.value->>'digest' order by e.value->>'digest'),'{}') into v_cost_digests
    from jsonb_array_elements(v_input->'costEnvelopes') e(value);
  if cardinality(v_token_digests) <> (select count(distinct u.item) from unnest(v_token_digests) as u(item))
     or cardinality(v_cost_digests) <> (select count(distinct u.item) from unnest(v_cost_digests) as u(item))
     or exists (select 1 from unnest(v_token_digests || v_cost_digests) as u(item) where u.item !~ '^[0-9a-f]{64}$')
     or v_decision->'tokenFitEvidenceDigests' is distinct from to_jsonb(v_token_digests)
     or v_decision->'costEnvelopeDigests' is distinct from to_jsonb(v_cost_digests)
     or v_decision->>'digest' is distinct from p_command->>'calibratedRouteDecisionDigest'
     or (v_decision->'routeDecision'->>'status' = 'blocked' and v_binding is distinct from 'null'::jsonb)
     or (v_decision->'routeDecision'->>'status' in ('selected','selected_approximate')
       and (jsonb_typeof(v_binding) is distinct from 'object'
         or v_binding->>'digest' is distinct from p_command->>'calibratedRouteBindingDigest'
         or v_binding->'allocationBinding' is distinct from v_binding_cmd->'bindingBody'
         or convert_from(v_binding_digest_body_bytes,'UTF8')::jsonb is distinct from v_binding - 'digest'
         or encode(extensions.digest(v_binding_digest_body_bytes,'sha256'),'hex') is distinct from p_command->>'calibratedRouteBindingDigest'))
     or (v_binding = 'null'::jsonb and (
         convert_from(v_binding_digest_body_bytes,'UTF8')::jsonb is distinct from jsonb_build_object(
           'schemaVersion',2,'routeDecisionDigest',v_decision->>'digest','binding',null)
         or encode(extensions.digest(v_binding_digest_body_bytes,'sha256'),'hex') is distinct from p_command->>'calibratedRouteBindingDigest')) then
    raise exception 'CALIBRATED_ROUTE_EVIDENCE_SET_MISMATCH' using errcode = 'P0001';
  end if;

  v_route_decision_id := (v_decision_cmd->>'routeDecisionId')::uuid;
  if v_binding_cmd is not null then v_route_binding_id := (v_binding_cmd->>'routeBindingId')::uuid; end if;
  v_result := private.persist_route_selection(p_worker,p_workspace_id,p_routing_job_id,p_fence,v_decision_cmd,v_binding_cmd);
  if v_route_binding_id is not null and not exists (
    select 1 from public.route_bindings b where b.workspace_id = p_workspace_id
      and b.route_binding_id = v_route_binding_id and b.route_decision_id = v_route_decision_id
  ) then
    raise exception 'CALIBRATED_ROUTE_BINDING_SCOPE_MISMATCH' using errcode = 'P0001';
  end if;

  select * into v_prior from private.calibrated_route_selections_v2 s
   where s.workspace_id = p_workspace_id and s.route_decision_id = v_route_decision_id;
  if found then
    if v_prior.package_digest is distinct from p_command->>'digest'
       or v_prior.calibrated_search_input_digest is distinct from p_command->>'calibratedSearchInputDigest'
       or v_prior.calibrated_decision_digest is distinct from p_command->>'calibratedRouteDecisionDigest'
       or v_prior.calibrated_binding_digest is distinct from p_command->>'calibratedRouteBindingDigest' then
      raise exception 'CALIBRATED_ROUTE_SELECTION_REPLAY_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion',2,'routeSelection',v_result,'calibratedRouteDecisionDigest',v_prior.calibrated_decision_digest,
      'calibratedRouteBindingDigest',v_prior.calibrated_binding_digest,'replayed',true);
  end if;

  insert into private.calibrated_route_selections_v2(
    workspace_id,route_decision_id,route_binding_id,calibrated_search_input,canonical_search_input,
    calibrated_search_input_digest,calibrated_decision,canonical_decision,calibrated_decision_digest,canonical_decision_digest_body,
    calibrated_binding,canonical_binding,canonical_binding_digest_body,calibrated_binding_digest,token_fit_evidence_digests,
    cost_envelope_digests,package_digest,canonical_package_digest_body,worker_id,lease_fence)
  values (p_workspace_id,v_route_decision_id,v_route_binding_id,v_input,v_input_bytes,
    p_command->>'calibratedSearchInputDigest',v_decision,v_decision_bytes,p_command->>'calibratedRouteDecisionDigest',v_decision_digest_body_bytes,
    v_binding,v_binding_bytes,v_binding_digest_body_bytes,p_command->>'calibratedRouteBindingDigest',v_token_digests,v_cost_digests,
    p_command->>'digest',v_package_digest_body_bytes,p_worker,p_fence);
  return jsonb_build_object('schemaVersion',2,'routeSelection',v_result,
    'calibratedRouteDecisionDigest',p_command->>'calibratedRouteDecisionDigest',
    'calibratedRouteBindingDigest',p_command->>'calibratedRouteBindingDigest','replayed',false);
end
$$;

alter function private.persist_calibrated_route_selection_v2(uuid,uuid,uuid,bigint,jsonb) owner to noitra_rpc_owner;
revoke all on function private.persist_calibrated_route_selection_v2(uuid,uuid,uuid,bigint,jsonb)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
grant execute on function private.persist_calibrated_route_selection_v2(uuid,uuid,uuid,bigint,jsonb) to noitra_worker;
reset role;
commit;
