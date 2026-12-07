import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const manifest = JSON.parse(await readFile(new URL("../docs/registry-sources/groq-public-model-facts-manifest.json", import.meta.url), "utf8"));
function psql(sql) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: sql, encoding: "utf8", windowsHide: true, timeout: 90_000, maxBuffer: 2 * 1024 * 1024,
  }).trim();
}
function state() {
  return execFileSync("docker", ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim();
}

const baseline = state();
if (baseline !== "261|20261206000006|0|0") throw new Error(`LOCAL_GROQ_FACTS_BASELINE_MISMATCH:${baseline}`);
const manifestLiteral = `'${JSON.stringify(manifest).replaceAll("'", "''")}'::jsonb`;
const qualification = `
do $check$
declare
  v_manifest jsonb := ${manifestLiteral};
  v_provider uuid;
  v_worker uuid := gen_random_uuid();
  v_job uuid := gen_random_uuid();
  v_observation uuid := gen_random_uuid();
  v_model text := 'openai/gpt-oss-20b';
  v_uri text := 'https://console.groq.com/docs/model/openai/gpt-oss-20b';
  v_time timestamptz := '2026-12-06T12:00:00Z';
  v_digest text := repeat('a',64);
  v_candidate jsonb;
  v_first jsonb;
  v_replay jsonb;
begin
  select id into strict v_provider from public.registry_providers where provider_key='groq';
  if v_provider <> (v_manifest->>'providerId')::uuid then
    v_manifest := jsonb_set(v_manifest,'{providerId}',to_jsonb(v_provider::text));
  end if;
  insert into public.registry_source_manifests(id,provider_id,source_key,revision,approval_state,host,paths,
    credential_role,response_schema_revision,coverage_scope_digest,pagination,request_timeout_ms,max_pages,
    max_decoded_bytes,manifest_digest)
  select (v_manifest->>'id')::uuid,v_provider,v_manifest->>'sourceKey',v_manifest->>'revision','approved',
    v_manifest->>'host',array(select jsonb_array_elements_text(v_manifest->'paths')),null,
    v_manifest->>'responseSchemaRevision',v_manifest->>'coverageScopeDigest',v_manifest->'pagination',
    (v_manifest->>'requestTimeoutMs')::integer,(v_manifest->>'maxPages')::integer,
    (v_manifest->>'maxDecodedBytes')::integer,v_manifest->>'manifestDigest';
  insert into public.registry_sync_jobs(id,provider_id,source_scope_digest,slot_at,ready_at,state,
    lease_owner,lease_until,fence,attempts)
  values(v_job,v_provider,v_manifest->>'coverageScopeDigest',v_time,v_time,'leased',v_worker,
    v_time+interval '5 minutes',1,1);
  insert into public.registry_observations(id,provider_id,source_manifest_id,source_key,scope_digest,source_type,
    verified_uri,fetched_at,effective_time_precision,effective_from,captured_payload_digest,private_capture_ref,
    parser_revision,authority,coverage_status,coverage_digest)
  values(v_observation,v_provider,(v_manifest->>'id')::uuid,v_manifest->>'sourceKey',
    v_manifest->>'coverageScopeDigest','documentation',v_uri,v_time,'instant',v_time,v_digest,
    'qualification/groq-model-facts/'||v_digest,v_manifest->>'responseSchemaRevision','official_structured','complete',v_digest);
  insert into public.registry_staging_pages(sync_job_id,fence,source_manifest_id,page_index,
    request_cursor_digest,response_digest,observation_id,item_count,next_cursor_digest)
  values(v_job,1,(v_manifest->>'id')::uuid,0,null,v_digest,v_observation,1,null);

  v_candidate := jsonb_build_object(
    'schemaVersion',1,'providerKey','groq','sourceManifestId',v_manifest->>'id',
    'sourceKey','groq.public-model-facts','sourceScopeDigest',v_manifest->>'coverageScopeDigest',
    'parserRevision','groq.public-model-facts.html.v1','modelId',v_model,'displayName','GPT OSS 20B',
    'publicDocumentationClaims',jsonb_build_object('inputUsdPerMillionTokens','0.17',
      'cachedInputUsdPerMillionTokens','0.09','outputUsdPerMillionTokens','0.36',
      'contextWindowTokens',131072,'maxOutputTokens',65536,'currency','USD'),
    'evidence',jsonb_build_array(jsonb_build_object('observationId',v_observation,'responseDigest',v_digest,
      'verifiedUri',v_uri,'fetchedAtUtc','2026-12-06T12:00:00.000Z')),
    'disposition','candidate_only_no_route_authority');

  if not private.valid_registry_groq_model_facts_candidate_v1(v_candidate)
    or private.valid_registry_groq_model_facts_candidate_v1(v_candidate||jsonb_build_object('routeEligible',true))
    or private.valid_registry_groq_model_facts_candidate_v1(jsonb_set(v_candidate,
      '{publicDocumentationClaims,inputUsdPerMillionTokens}',to_jsonb('unknown'::text))) then
    raise exception 'GROQ_FACT_CANDIDATE_VALIDATOR_QUALIFICATION_FAILED';
  end if;
  select private.record_registry_groq_model_facts_candidates_v1(v_job,v_worker,1,jsonb_build_array(v_candidate)) into v_first;
  select private.record_registry_groq_model_facts_candidates_v1(v_job,v_worker,1,jsonb_build_array(v_candidate)) into v_replay;
  if v_first->>'inserted'<>'1' or v_first->>'replayed'<>'0'
    or v_replay->>'inserted'<>'0' or v_replay->>'replayed'<>'1'
    or (select count(*) from public.registry_groq_model_facts_candidates where sync_job_id=v_job)<>1 then
    raise exception 'GROQ_FACT_CANDIDATE_REPLAY_QUALIFICATION_FAILED';
  end if;

  begin
    perform private.record_registry_groq_model_facts_candidates_v1(v_job,v_worker,1,
      jsonb_build_array(jsonb_set(v_candidate,'{evidence,0,responseDigest}',to_jsonb(repeat('b',64)))));
    raise exception 'GROQ_FACT_UNBOUND_EVIDENCE_WAS_ACCEPTED';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'REGISTRY_GROQ_FACT_EVIDENCE_UNBOUND' then raise; end if;
  end;
  if (select count(*) from public.registry_groq_model_facts_candidates where sync_job_id=v_job)<>1
    or exists(select 1 from public.registry_endpoint_configs where provider_id=v_provider
      and config_key='qualification.groq-model-facts') then
    raise exception 'GROQ_FACT_CANDIDATE_AUTHORITY_LEAK';
  end if;
end
$check$;
`;
psql(`begin;\nset local lock_timeout='5s';\nset local statement_timeout='45s';\n${qualification}\nrollback;`);
if (state() !== baseline) throw new Error("LOCAL_GROQ_FACTS_BEHAVIOR_NOT_ROLLED_BACK");
process.stdout.write(`${JSON.stringify({ projectId, migration: "20261206000006", validCandidateAccepted: true,
  tamperedCandidateRejected: true, scanFenceAndObservationBinding: true, idempotentReplay: true,
  routeAuthorityGranted: false, rollback: "passed", committedFixtures: false })}\n`);
