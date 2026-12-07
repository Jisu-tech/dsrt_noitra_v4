import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { canonicalJson, digestJson } from "../packages/admission/src/canonical.ts";
import { createRegistryProviderPartitionCandidateBundleV1 } from "../packages/registry/src/provider-partition-candidate-bundle.ts";
import { sealRegistryObservationV1 } from "../packages/registry/src/index.ts";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const baseline = "270|20261207000005|0|0|0";
const providerId = execFileSync("docker", ["exec", "supabase_db_noitra-n4-qual", "psql", "-X", "-U", "supabase_admin",
  "-d", "postgres", "-qAt", "-c", "select id from public.registry_providers where provider_key='groq'"],
{ encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim();
if (!/^[0-9a-f-]{36}$/iu.test(providerId)) throw new Error("LOCAL_GROQ_PROVIDER_ID_UNAVAILABLE");

function psql(sql) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-U", "supabase_admin", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: sql, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
  }).trim();
}

function state() {
  return execFileSync("docker", ["exec", container, "psql", "-X", "-U", "supabase_admin", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces)||'|'||(select count(*) from private.registry_provider_partition_candidate_imports) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim();
}

if (state() !== baseline) throw new Error(`LOCAL_CANDIDATE_IMPORT_BASELINE_MISMATCH:${state()}`);

const ids = Object.fromEntries(["actor", "workspace", "job", "manifest", "observation", "candidate", "identity"]
  .map((name) => [name, randomUUID()]));
const scopeDigest = "a".repeat(64);
const payloadDigest = "b".repeat(64);
const candidateDigest = "d".repeat(64);
const candidateSetDigest = createHash("sha256").update(candidateDigest, "utf8").digest("hex");
const capturedAt = new Date().toISOString();
const verifiedUri = "https://api.groq.com/openai/v1/models";
const inventoryCandidate = {
  schemaVersion: 1,
  providerKey: "groq",
  sourceManifestId: ids.manifest,
  sourceKey: "groq.models.v1",
  sourceScopeDigest: scopeDigest,
  parserRevision: "groq.models.v1",
  modelId: "openai/gpt-oss-20b",
  displayName: "openai/gpt-oss-20b",
  lifecycle: "active",
  evidence: [{ observationId: ids.observation, responseDigest: payloadDigest, verifiedUri, fetchedAtUtc: capturedAt }],
  disposition: "candidate_only",
};
const observation = sealRegistryObservationV1({
  schemaVersion: 1,
  id: ids.observation,
  providerId,
  sourceId: "groq.models.v1",
  scopeDigest,
  sourceType: "inventory",
  verifiedUri,
  fetchedAtUtc: capturedAt,
  effectiveTime: { precision: "unknown", sourceText: null },
  capturedPayloadDigest: payloadDigest,
  privateCaptureRef: `qualification/${ids.observation}`,
  parserRevision: "groq.models.v1",
  authority: "official_structured",
  coverageStatus: "complete",
  coverageDigest: scopeDigest,
  recordedAtUtc: capturedAt,
});
assert.ok(observation, "synthetic source observation must satisfy the production observation schema");
const input = {
  schemaVersion: 1,
  providerId: observation.providerId,
  providerKey: "groq",
  inventoryScopeDigest: scopeDigest,
  inventoryObservationIds: [ids.observation],
  expectedModelIdentities: [{ schemaVersion: 1, id: ids.identity, providerId: observation.providerId,
    familyId: null, providerModelId: inventoryCandidate.modelId }],
  inventoryCandidates: [{ modelIdentityId: ids.identity, candidateDigest, candidate: inventoryCandidate }],
  observations: [observation],
  routeCandidates: [],
};
const structural = createRegistryProviderPartitionCandidateBundleV1(input);
assert.equal(structural.ok, true, "synthetic input must satisfy the same structural bundle contract as production");
if (!structural.ok) throw new Error(`QUALIFICATION_BUNDLE_INVALID:${structural.reason}`);

const bundleBytes = Buffer.from(canonicalJson(input), "utf8");
const bundleDigest = digestJson(input);
const bundleBase64 = bundleBytes.toString("base64");
const candidateBase64 = Buffer.from(canonicalJson(inventoryCandidate), "utf8").toString("base64");
const scope = scopeDigest;
const payload = payloadDigest;
const sourceManifestDigest = "c".repeat(64);
const sourceScanDigest = "e".repeat(64);
const reviewEvidenceDigest = "f".repeat(64);
const decisionDigest = "1".repeat(64);

const qualificationSql = `
begin;
set local lock_timeout='5s';
set local statement_timeout='45s';
do $qualification$
declare
  v_provider uuid;
  v_candidate jsonb:=convert_from(decode('${candidateBase64}','base64'),'UTF8')::jsonb;
  v_bundle jsonb:=convert_from(decode('${bundleBase64}','base64'),'UTF8')::jsonb;
  v_canonical bytea:=decode('${bundleBase64}','base64');
  v_digest text:='${bundleDigest}';
  v_import jsonb;
  v_replay jsonb;
  v_tampered jsonb;
  v_tampered_bytes bytea;
  v_tampered_digest text;
  v_tamper_rejected boolean:=false;
  v_provider_binding_rejected boolean:=false;
  v_wrong_manifest_rejected boolean:=false;
  v_import_count integer;
  v_partition_count integer;
  v_route_count integer;
begin
  select id into strict v_provider from public.registry_providers where provider_key='groq';
  insert into auth.users(id,aud,role,email,email_confirmed_at,created_at,updated_at,is_anonymous,is_sso_user)
    values('${ids.actor}','authenticated','authenticated','qualification-${ids.actor}@example.invalid',clock_timestamp(),clock_timestamp(),clock_timestamp(),false,false);
  insert into public.workspaces(id,name,state) values('${ids.workspace}','Candidate import qualification','active');
  insert into public.memberships(workspace_id,user_id,role,state) values('${ids.workspace}','${ids.actor}','owner','active');
  insert into public.registry_source_manifests(id,provider_id,source_key,revision,approval_state,host,paths,credential_role,
    response_schema_revision,coverage_scope_digest,pagination,request_timeout_ms,max_pages,max_decoded_bytes,manifest_digest)
  values('${ids.manifest}',v_provider,'groq.models.v1','qualification-${ids.manifest}','approved','api.groq.com',
    array['/openai/v1/models'],null,'groq.models.v1','${scope}'::text,'{"kind":"none"}'::jsonb,5000,1,1048576,'${sourceManifestDigest}');
  insert into public.registry_sync_jobs(id,provider_id,source_scope_digest,slot_at,state,fence,attempts)
  values('${ids.job}',v_provider,'${scope}',date_trunc('day',clock_timestamp())+interval '6 hours','succeeded',1,1);
  insert into public.registry_observations(id,provider_id,source_manifest_id,source_key,scope_digest,source_type,verified_uri,
    fetched_at,effective_time_precision,captured_payload_digest,private_capture_ref,parser_revision,authority,coverage_status,coverage_digest,recorded_at)
  values('${ids.observation}',v_provider,'${ids.manifest}','groq.models.v1','${scope}','inventory','${verifiedUri}',
    '${capturedAt}'::timestamptz,'unknown','${payload}', 'qualification/${ids.observation}','groq.models.v1',
    'official_structured','complete','${scope}','${capturedAt}'::timestamptz);
  insert into public.registry_staging_pages(sync_job_id,fence,source_manifest_id,page_index,request_cursor_digest,
    response_digest,observation_id,item_count,next_cursor_digest)
  values('${ids.job}',1,'${ids.manifest}',0,null,'${payload}','${ids.observation}',1,null);
  insert into public.registry_model_inventory_candidates(id,sync_job_id,scan_fence,provider_id,source_manifest_id,
    source_scope_digest,model_id,parser_revision,candidate,candidate_digest)
  values('${ids.candidate}','${ids.job}',1,v_provider,'${ids.manifest}','${scope}',v_candidate->>'modelId',
    'groq.models.v1',v_candidate,'${candidateDigest}');
  insert into public.provider_model_identities(id,provider_id,family_id,provider_model_id)
  values('${ids.identity}',v_provider,null,v_candidate->>'modelId');
  insert into public.registry_scan_completions(sync_job_id,scan_fence,provider_id,source_scope_digest,manifest_ids,source_digest,scanner_id)
  values('${ids.job}',1,v_provider,'${scope}',array['${ids.manifest}'::uuid],'${sourceScanDigest}','${ids.actor}');
  insert into public.registry_model_identity_evidence(provider_id,model_identity_id,candidate_id,sync_job_id,scan_fence,
    observation_id,candidate_digest)
  values(v_provider,'${ids.identity}','${ids.candidate}','${ids.job}',1,'${ids.observation}','${candidateDigest}');
  insert into public.registry_model_identity_reviews(sync_job_id,scan_fence,provider_id,source_manifest_id,source_scope_digest,
    candidate_set_digest,candidate_count,identity_count,review_evidence_digest,decision_digest,reason_code,reviewer_id)
  values('${ids.job}',1,v_provider,'${ids.manifest}','${scope}','${candidateSetDigest}',1,1,'${reviewEvidenceDigest}',
    '${decisionDigest}','ROLLBACK_QUALIFICATION','${ids.actor}');

  v_import:=private.import_registry_provider_partition_candidate_v1('${ids.workspace}','${ids.actor}','${ids.job}',1,
    '${ids.manifest}',v_bundle,v_canonical,'{}'::jsonb,v_digest,'ROLLBACK_QUALIFICATION');
  if v_import->>'status'<>'imported' or (v_import->>'routeCandidateCount')::integer<>0
     or v_import->>'routeAuthority'<>'candidate_only_no_route_authority' or v_import->>'published'<>'false' then
    raise exception 'CANDIDATE_IMPORT_RECEIPT_INVALID';
  end if;
  v_replay:=private.import_registry_provider_partition_candidate_v1('${ids.workspace}','${ids.actor}','${ids.job}',1,
    '${ids.manifest}',v_bundle,v_canonical,'{}'::jsonb,v_digest,'ROLLBACK_QUALIFICATION');
  if v_replay->>'status'<>'already_imported' or v_replay->>'importId'<>v_import->>'importId'
     or v_replay->>'partitionId'<>v_import->>'partitionId'
     or v_replay->>'routeCandidateCount' is distinct from '0'
     or v_replay->>'expectedModelCount' is distinct from '1'
     or v_replay->>'observationCount' is distinct from '1'
     or v_replay->>'routeAuthority'<>'candidate_only_no_route_authority' or v_replay->>'published'<>'false' then
    raise exception 'CANDIDATE_IMPORT_REPLAY_RECEIPT_INVALID:%',v_replay::text;
  end if;

  v_tampered:=jsonb_set(v_bundle,'{inventoryCandidates,0,candidate,displayName}','"tampered model identity"'::jsonb);
  v_tampered_bytes:=convert_to(v_tampered::text,'UTF8');
  v_tampered_digest:=encode(extensions.digest(v_tampered_bytes,'sha256'),'hex');
  begin
    perform private.import_registry_provider_partition_candidate_v1('${ids.workspace}','${ids.actor}','${ids.job}',1,
      '${ids.manifest}',v_tampered,v_tampered_bytes,'{}'::jsonb,v_tampered_digest,'ROLLBACK_QUALIFICATION');
  exception when sqlstate 'P0001' then
    if sqlerrm<>'REGISTRY_PARTITION_INVENTORY_CANDIDATE_MISMATCH' then raise; end if;
    v_tamper_rejected:=true;
  end;
  if not v_tamper_rejected then raise exception 'CANDIDATE_IMPORT_TAMPER_NOT_REJECTED'; end if;

  begin
    perform private.import_registry_provider_partition_candidate_v1('${ids.workspace}','${ids.actor}','${ids.job}',1,
      '${ids.manifest}',jsonb_set(v_bundle,'{providerKey}','"openrouter"'::jsonb),v_canonical,'{}'::jsonb,
      '${bundleDigest}','ROLLBACK_QUALIFICATION');
  exception when sqlstate 'P0001' then
    if sqlerrm<>'INVALID_REGISTRY_PARTITION_IMPORT' then raise; end if;
    v_provider_binding_rejected:=true;
  end;
  if not v_provider_binding_rejected then raise exception 'CROSS_PROVIDER_EVIDENCE_NOT_REJECTED'; end if;
  begin
    perform private.import_registry_provider_partition_candidate_v1('${ids.workspace}','${ids.actor}','${ids.job}',1,
      '${ids.identity}',v_bundle,v_canonical,'{}'::jsonb,'${bundleDigest}','ROLLBACK_QUALIFICATION');
  exception when sqlstate 'P0001' then
    if sqlerrm<>'REGISTRY_PARTITION_SCAN_BINDING_MISMATCH' then raise; end if;
    v_wrong_manifest_rejected:=true;
  end;
  if not v_wrong_manifest_rejected then raise exception 'CROSS_PROVIDER_MANIFEST_NOT_REJECTED'; end if;

  select count(*)::integer into v_import_count from private.registry_provider_partition_candidate_imports
    where workspace_id='${ids.workspace}' and sync_job_id='${ids.job}';
  select count(*)::integer into v_partition_count from public.registry_provider_partitions p where p.id=(v_import->>'partitionId')::uuid;
  select count(*)::integer into v_route_count from public.registry_partition_deployments d where d.partition_id=(v_import->>'partitionId')::uuid;
  if v_import_count<>1 or v_partition_count<>1 or v_route_count<>0 then raise exception 'CANDIDATE_IMPORT_SIDE_EFFECTS_INVALID'; end if;
  raise notice 'QUALIFIED: import, replay, tamper rejection, cross-provider manifest rejection, no routes, and rollback';
end
$qualification$;
rollback;
`;

psql(qualificationSql);
if (state() !== baseline) throw new Error(`LOCAL_CANDIDATE_IMPORT_ROLLBACK_MISMATCH:${state()}`);
process.stdout.write(`${JSON.stringify({ projectId, isolation: "noitra-n4-qual", migration: "20261206000005",
  candidateImport: "passed", idempotentReplayReceipt: "passed", tamperRejection: "passed",
  providerBindingRejection: "passed", routeRowsCreated: 0, transaction: "rolled_back", baselinePreserved: true })}\n`);
