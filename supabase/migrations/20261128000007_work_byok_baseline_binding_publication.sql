-- Admit only the contracted single-node Work/raw BYOK baseline through the
-- existing route-binding and classification guards. Search validation stays
-- unchanged and continues through its existing checks.
begin;
set local role noitra_rpc_owner;

do $migration$
declare
  v_definition text;
  v_updated text;
  v_old text;
  v_new text;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'private.validate_route_binding_publication()'::regprocedure);
  v_old := $old$
  if not found or v_decision.decision_kind <> 'search'
     or v_decision.status not in ('selected', 'selected_approximate') then
    raise exception 'ROUTE_BINDING_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;$old$;
  v_new := $new$
  if not found then
    raise exception 'ROUTE_BINDING_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if v_decision.decision_kind = 'baseline' then
    if v_decision.status <> 'selected' or v_decision.mode <> 'work'
       or v_decision.lane_kind <> 'raw' or v_decision.plan_digest is not null
       or v_decision.selection_basis <> 'pinned_baseline'
       or v_decision.baseline_contract_digest is null
       or v_decision.decision_input->>'schemaVersion' is distinct from '1'
       or v_decision.decision_input->>'mode' is distinct from 'work'
       or v_decision.decision_input->>'lane' is distinct from 'raw'
       or v_decision.decision_input->>'runId' is distinct from new.run_id::text
       or v_decision.decision_input->>'laneId' is distinct from new.lane_id::text
       or v_decision.decision_input->>'stageGeneration' is distinct from new.stage_generation::text
       or v_decision.decision_input->>'baselineContractDigest' is distinct from v_decision.baseline_contract_digest
       or v_decision.decision_input#>>'{baselineContract,digest}' is distinct from v_decision.baseline_contract_digest
       or v_decision.decision_input#>>'{baselineContract,workspaceId}' is distinct from new.workspace_id::text
       or v_decision.decision_input#>>'{baselineContract,runId}' is distinct from new.run_id::text
       or v_decision.decision_input#>>'{baselineContract,laneId}' is distinct from new.lane_id::text
       or v_decision.decision_input#>>'{baselineContract,stageGeneration}' is distinct from new.stage_generation::text
       or v_decision.decision_body->>'schemaVersion' is distinct from '1'
       or v_decision.decision_body->>'decisionKind' is distinct from 'baseline'
       or v_decision.decision_body->>'status' is distinct from 'selected'
       or v_decision.decision_body->>'reasonCode' is distinct from 'PINNED_BYOK_BASELINE'
       or v_decision.decision_body->>'selectionBasis' is distinct from 'pinned_baseline'
       or v_decision.decision_body->>'inputDigest' is distinct from v_decision.input_digest
       or v_decision.decision_body->>'baselineContractDigest' is distinct from v_decision.baseline_contract_digest
       or v_decision.decision_body->>'digest' is distinct from v_decision.route_decision_digest
       or new.route_decision_digest is distinct from v_decision.route_decision_digest
       or new.predecessor_binding_digest is not null
       or new.binding_body->>'schemaVersion' is distinct from '1'
       or new.binding_body->>'mode' is distinct from 'work'
       or new.binding_body->>'lane' is distinct from 'raw'
       or new.binding_body ? 'planDigest'
       or new.binding_body->>'intakeDigest' is distinct from v_decision.decision_input->>'intakeDigest'
       or new.binding_body->>'baselineContractDigest' is distinct from v_decision.baseline_contract_digest
       or new.binding_body->>'dataPolicyDigest' is distinct from v_decision.decision_input#>>'{baselineContract,boundNode,dataPolicyDigest}'
       or new.binding_body->>'dataClassificationDigest' is distinct from v_decision.decision_input#>>'{baselineContract,classificationReceipt,dataClassificationDigest}'
       or new.binding_body->'requiredDataClasses' is distinct from v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}'
       or new.binding_body->>'catalogDigest' is distinct from v_decision.decision_input->>'catalogDigest'
       or new.binding_body->>'routeDecisionDigest' is distinct from v_decision.route_decision_digest
       or new.binding_body->>'selectionBasis' is distinct from 'pinned_baseline'
       or new.binding_body->>'stageGeneration' is distinct from new.stage_generation::text
       or new.binding_body->>'allocationSetDigest' is distinct from v_decision.decision_input->>'allocationSetDigest'
       or new.allocation_set_digest is distinct from v_decision.decision_input->>'allocationSetDigest'
       or new.binding_body->>'costModelRevision' is distinct from v_decision.decision_input->>'costModelRevision'
       or new.binding_body->>'policyRevision' is distinct from (
         select pr.revision from public.policy_revisions pr where pr.id = v_decision.policy_revision_id)
       or jsonb_typeof(new.binding_body->'nodes') is distinct from 'array'
       or jsonb_array_length(new.binding_body->'nodes') <> 1
       or new.binding_body->'nodes'->0 is distinct from v_decision.decision_input#>'{baselineContract,boundNode}'
       or new.binding_body->'qualityEvidenceRefs' is distinct from '[]'::jsonb
       or jsonb_typeof(new.binding_body->'tokensAndCharges') is distinct from 'array'
       or jsonb_array_length(new.binding_body->'tokensAndCharges') <> 4 then
      raise exception 'ROUTE_BINDING_BASELINE_PINS_MISMATCH' using errcode = 'P0001';
    end if;
    return new;
  end if;

  if v_decision.decision_kind <> 'search'
     or v_decision.status not in ('selected', 'selected_approximate') then
    raise exception 'ROUTE_BINDING_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;$new$;
  v_updated := replace(v_definition, v_old, v_new);
  if v_updated = v_definition then
    raise exception 'ROUTE_BINDING_PUBLICATION_SOURCE_MISMATCH' using errcode = '55000';
  end if;
  execute v_updated;

  v_definition := pg_catalog.pg_get_functiondef(
    'private.guard_route_binding_data_class_evidence_v1()'::regprocedure);
  v_old := $old$
  if not found or v_decision.status not in ('selected','selected_approximate')
     or v_decision.decision_kind <> 'search' then
    raise exception 'DATA_CLASS_ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;$old$;
  v_new := $new$
  if not found then
    raise exception 'DATA_CLASS_ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;

  if v_decision.decision_kind = 'baseline' then
    if v_decision.status <> 'selected' or v_decision.mode <> 'work' or v_decision.lane_kind <> 'raw'
       or v_decision.plan_digest is not null or v_decision.baseline_contract_digest is null
       or v_decision.decision_input#>>'{baselineContract,digest}' is distinct from v_decision.baseline_contract_digest
       or new.binding_body->>'mode' is distinct from 'work'
       or new.binding_body->>'lane' is distinct from 'raw'
       or new.binding_body->>'baselineContractDigest' is distinct from v_decision.baseline_contract_digest
       or coalesce(new.binding_body->>'dataPolicyDigest','') !~ '^[0-9a-f]{64}$'
       or coalesce(new.binding_body->>'dataClassificationDigest','') !~ '^[0-9a-f]{64}$'
       or not private.is_canonical_data_class_set_v1(new.binding_body->'requiredDataClasses')
       or new.binding_body->>'dataPolicyDigest' is distinct from v_decision.decision_input#>>'{baselineContract,boundNode,dataPolicyDigest}'
       or new.binding_body->>'dataClassificationDigest' is distinct from v_decision.decision_input#>>'{baselineContract,classificationReceipt,dataClassificationDigest}'
       or new.binding_body->'requiredDataClasses' is distinct from v_decision.decision_input#>'{baselineContract,classificationReceipt,requiredDataClasses}'
       or new.binding_body->>'dataClassificationDigest' is distinct from v_decision.decision_input#>>'{baselineContract,boundNode,dataClassificationDigest}'
       or new.binding_body->'requiredDataClasses' is distinct from v_decision.decision_input#>'{baselineContract,boundNode,requiredDataClasses}'
       or jsonb_typeof(new.binding_body->'nodes') is distinct from 'array'
       or jsonb_array_length(new.binding_body->'nodes') <> 1
       or new.binding_body->'nodes'->0 is distinct from v_decision.decision_input#>'{baselineContract,boundNode}'
       or not private.is_canonical_data_class_set_v1(new.binding_body->'nodes'->0->'allowedDataClasses')
       or exists (select 1 from jsonb_array_elements_text(new.binding_body->'requiredDataClasses') c(value)
                   where not (new.binding_body->'nodes'->0->'allowedDataClasses' ? c.value))
       or new.binding_body->'nodes'->0->'requiredDataClasses' is distinct from new.binding_body->'requiredDataClasses' then
      raise exception 'DATA_CLASS_BASELINE_BINDING_MISMATCH' using errcode = '23514';
    end if;
    return new;
  end if;

  if v_decision.status not in ('selected','selected_approximate') or v_decision.decision_kind <> 'search' then
    raise exception 'DATA_CLASS_ROUTE_DECISION_UNAVAILABLE' using errcode = 'P0001';
  end if;$new$;
  v_updated := replace(v_definition, v_old, v_new);
  if v_updated = v_definition then
    raise exception 'DATA_CLASS_EVIDENCE_SOURCE_MISMATCH' using errcode = '55000';
  end if;
  execute v_updated;
end
$migration$;

reset role;
commit;
