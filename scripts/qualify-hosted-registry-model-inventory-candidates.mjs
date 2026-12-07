import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 172;
const BASELINE_VERSION = "20261127000009";
const MIGRATION = "20261127000010_registry_model_inventory_candidates.sql";
let phase = "config";

function config() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) throw new Error("HOSTED_DB_QUALIFICATION_CONFIG_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText, caFile };
}

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

async function main() {
  const { ref, urlText, caFile } = config();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-model-inventory-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    phase = "baseline";
    const baseline = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    const row = baseline.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    const ddlRole = await client.query(`select has_schema_privilege(current_user,'public','CREATE') as public_schema_create,
      has_schema_privilege('noitra_rpc_owner','public','USAGE') as rpc_public_usage,
      has_schema_privilege('noitra_rpc_owner','private','CREATE') as rpc_private_create`);
    if (Object.values(ddlRole.rows[0]).some((value) => value !== true)) throw new Error("HOSTED_MIGRATION_SCHEMA_PRIVILEGE_MISSING");
    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-model-inventory-qualification',0))");
    phase = "migration_ddl";
    await client.query(migrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8")));
    await client.query("reset role");

    phase = "privilege_postconditions";
    const privilege = await client.query(`select
      to_regclass('public.registry_model_inventory_candidates') is not null as candidate_table,
      to_regprocedure('private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)') is not null as record_rpc,
      to_regprocedure('private.registry_model_candidate_scan_complete_v1(uuid,bigint)') is not null as visibility_rpc,
      has_function_privilege('noitra_worker','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_allowed,
      has_function_privilege('noitra_registry_scanner','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as scanner_allowed,
      not has_function_privilege('noitra_web','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as web_denied,
      not has_function_privilege('noitra_registry_operator','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as operator_write_denied,
      not has_function_privilege('authenticated','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as auth_denied,
      not has_function_privilege('public','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as public_denied,
      has_table_privilege('noitra_registry_operator','public.registry_model_inventory_candidates','SELECT') as operator_read_grant,
      not has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') as web_table_denied,
      not has_table_privilege('noitra_worker','public.registry_model_inventory_candidates','SELECT') as worker_table_denied,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_model_inventory_candidates'::regclass) as rls_enabled,
      exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.registry_model_inventory_candidates'::regclass
        and tgname='registry_model_inventory_candidates_append_only' and not tgisinternal) as append_only_trigger,
      exists(select 1 from pg_catalog.pg_policies where schemaname='public'
        and tablename='registry_model_inventory_candidates' and policyname='registry_model_inventory_candidates_completed_scan_read') as completion_policy`);
    if (Object.values(privilege.rows[0]).some((value) => value !== true)) throw new Error("MIGRATION_PRIVILEGE_POSTCONDITION_FAILED");

    phase = "invalid_request_rejection";
    let invalidRejected = false;
    let invalidRequestError = null;
    await client.query("savepoint invalid_candidate_request");
    try {
      await client.query("select private.record_registry_model_inventory_candidates_v1(null,null,null,'[]'::jsonb)");
    } catch (error) {
      invalidRequestError = error;
      invalidRejected = error?.code === "P0001" && error?.message === "INVALID_REQUEST";
    }
    await client.query("rollback to savepoint invalid_candidate_request");
    await client.query("release savepoint invalid_candidate_request");
    if (!invalidRejected) throw new Error(`INVALID_CANDIDATE_REQUEST_NOT_REJECTED:${invalidRequestError?.code ?? "NO_ERROR"}:${invalidRequestError?.message ?? "returned"}`);

    phase = "synthetic_fixture";
    phase = "qualification_helper_create";
    try {
    await client.query(`create function private.qualify_registry_model_inventory_candidate_write_v1()
      returns jsonb language plpgsql security definer set search_path='' as $$
      declare
       v_provider_id uuid; v_provider_key text; v_manifest_id uuid:=gen_random_uuid(); v_job_id uuid:=gen_random_uuid();
       v_observation_id uuid:=gen_random_uuid(); v_worker_id uuid:=gen_random_uuid(); v_model_id text;
       v_scope text:=repeat('a',64); v_response text:=repeat('b',64); v_source_key text:='qualification.registry-candidate';
       v_fetched timestamptz:=clock_timestamp(); v_candidate jsonb; v_first jsonb; v_replay jsonb;
       v_hidden boolean; v_visible boolean; v_count integer; v_conflict_rejected boolean:=false;
      begin
       select id,provider_key into v_provider_id,v_provider_key from public.registry_providers where provider_key='openrouter';
       if not found then raise exception 'QUALIFICATION_PROVIDER_UNAVAILABLE'; end if;
       v_model_id:='qualification:'||gen_random_uuid()::text;
       insert into public.registry_source_manifests(id,provider_id,source_key,revision,approval_state,host,paths,credential_role,
        response_schema_revision,coverage_scope_digest,pagination,request_timeout_ms,max_pages,max_decoded_bytes,manifest_digest)
       values(v_manifest_id,v_provider_id,v_source_key,'qualification-1','approved','openrouter.ai',array['/api/v1/models'],null,
        'openrouter.models.v1',v_scope,'{"kind":"none"}'::jsonb,5000,1,1048576,repeat('c',64));
       insert into public.registry_sync_jobs(id,provider_id,source_scope_digest,slot_at,state,lease_owner,lease_until,fence,attempts)
       values(v_job_id,v_provider_id,v_scope,date_trunc('day',clock_timestamp())+interval '6 hours','leased',v_worker_id,
        clock_timestamp()+interval '2 minutes',1,1);
       insert into public.registry_observations(id,provider_id,source_manifest_id,source_key,scope_digest,source_type,verified_uri,
        fetched_at,effective_time_precision,captured_payload_digest,private_capture_ref,parser_revision,authority,coverage_status,coverage_digest)
       values(v_observation_id,v_provider_id,v_manifest_id,v_source_key,v_scope,'inventory','https://openrouter.ai/api/v1/models',
        v_fetched,'unknown',v_response,'noitra-registry-evidence/qualification','raw_capture_v1','official_structured','partial',null);
       insert into public.registry_staging_pages(sync_job_id,fence,source_manifest_id,page_index,request_cursor_digest,
        response_digest,observation_id,item_count,next_cursor_digest)
       values(v_job_id,1,v_manifest_id,0,null,v_response,v_observation_id,1,null);
       v_candidate:=jsonb_build_object('schemaVersion',1,'providerKey',v_provider_key,'sourceManifestId',v_manifest_id,
        'sourceKey',v_source_key,'sourceScopeDigest',v_scope,'parserRevision','openrouter.models.v1','modelId',v_model_id,
        'displayName','Qualification candidate','lifecycle','unknown','evidence',jsonb_build_array(jsonb_build_object(
         'observationId',v_observation_id,'responseDigest',v_response,'verifiedUri','https://openrouter.ai/api/v1/models',
         'fetchedAtUtc',v_fetched)),'disposition','candidate_only');
       select private.record_registry_model_inventory_candidates_v1(v_job_id,v_worker_id,1,jsonb_build_array(v_candidate)) into v_first;
       select private.record_registry_model_inventory_candidates_v1(v_job_id,v_worker_id,1,jsonb_build_array(v_candidate)) into v_replay;
       if (v_first->>'inserted')::integer<>1 or (v_first->>'replayed')::integer<>0
        or (v_replay->>'inserted')::integer<>0 or (v_replay->>'replayed')::integer<>1 then
        raise exception 'CANDIDATE_IDEMPOTENCY_POSTCONDITION_FAILED';
       end if;
       begin
        perform private.record_registry_model_inventory_candidates_v1(v_job_id,v_worker_id,1,
         jsonb_build_array(jsonb_set(v_candidate,'{displayName}','"Conflicting candidate"'::jsonb)));
       exception when sqlstate 'P0001' then
        if sqlerrm<>'REGISTRY_CANDIDATE_CONFLICT' then raise; end if;
        v_conflict_rejected:=true;
       end;
       if not v_conflict_rejected then raise exception 'CANDIDATE_CONFLICT_NOT_REJECTED'; end if;
       v_hidden:=private.registry_model_candidate_scan_complete_v1(v_job_id,1);
       if v_hidden then raise exception 'INCOMPLETE_SCAN_CANDIDATE_VISIBLE'; end if;
       insert into public.registry_scan_completions(sync_job_id,scan_fence,provider_id,source_scope_digest,manifest_ids,source_digest,scanner_id)
       values(v_job_id,1,v_provider_id,v_scope,array[v_manifest_id],repeat('d',64),v_worker_id);
       v_visible:=private.registry_model_candidate_scan_complete_v1(v_job_id,1);
       select count(*)::integer into v_count from public.registry_model_inventory_candidates where sync_job_id=v_job_id and scan_fence=1;
       if not v_visible or v_count<>1 then raise exception 'COMPLETED_SCAN_CANDIDATE_VISIBILITY_FAILED'; end if;
       return jsonb_build_object('candidateWrite',true,'idempotentReplay',true,'conflictRejected',v_conflict_rejected,
        'incompleteScanHidden',not v_hidden,'completedScanVisible',v_visible,'candidateCount',v_count);
      end $$`);
    } catch (error) {
      const code = typeof error?.code === "string" && /^[A-Z0-9]{5}$/u.test(error.code) ? error.code : "NO_CODE";
      throw new Error(`QUALIFICATION_HELPER_CREATE_FAILED_${code}`);
    }
    phase = "qualification_helper_owner";
    await client.query("alter function private.qualify_registry_model_inventory_candidate_write_v1() owner to noitra_rpc_owner");
    phase = "qualification_helper_grant";
    await client.query("set local role noitra_rpc_owner");
    await client.query("grant execute on function private.qualify_registry_model_inventory_candidate_write_v1() to postgres");
    await client.query("reset role");
    phase = "candidate_idempotency_and_conflict";
    const qualification = await client.query("select private.qualify_registry_model_inventory_candidate_write_v1() as result");
    const result = qualification.rows[0].result;
    if (result.candidateWrite !== true || result.idempotentReplay !== true || result.conflictRejected !== true
      || result.incompleteScanHidden !== true || result.completedScanVisible !== true || result.candidateCount !== 1) {
      throw new Error("CANDIDATE_QUALIFICATION_POSTCONDITION_FAILED");
    }

    phase = "rollback_and_baseline_check";
    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_model_inventory_candidates') is null as candidate_table_absent,
      to_regprocedure('private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)') is null as record_rpc_absent,
      to_regprocedure('private.registry_model_candidate_scan_complete_v1(uuid,bigint)') is null as visibility_rpc_absent`);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_version !== BASELINE_VERSION
      || final.candidate_table_absent !== true || final.record_rpc_absent !== true || final.visibility_rpc_absent !== true) {
      throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.version, migration: MIGRATION,
      transaction: "rolled_back", modelCandidateWrite: "lease_fenced_and_evidence_bound", replay: "idempotent",
      conflict: "rejected", reviewerVisibility: "completed_scans_only", migrationCountAfter: Number(final.migration_count),
      latestVersionAfter: final.latest_version })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve original failure */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const text = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  const code = typeof error?.code === "string" && /^[A-Z0-9]{5}$/u.test(error.code) ? `${error.code}:` : "";
  const normalized = text.replace(/[\r\n\t]+/gu, " ").replace(/\s{2,}/gu, " ").slice(0, 180);
  const safe = /^[A-Za-z][A-Za-z0-9_.: /-]{0,250}$/u.test(normalized) ? `${code}${normalized}` : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${phase}:${safe}\n`);
  process.exitCode = 1;
});
