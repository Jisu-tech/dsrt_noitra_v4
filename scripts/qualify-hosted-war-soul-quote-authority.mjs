import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const MIGRATIONS = [
  "20261128000009_war_soul_byok_quote_authority.sql",
  "20261128000010_war_soul_byok_quote.sql",
  "20261128000011_war_soul_byok_two_lane_admission.sql",
  "20261128000012_war_soul_byok_raw_route_source.sql",
  "20261128000013_war_soul_byok_raw_route_queue.sql",
  "20261128000014_war_soul_byok_raw_economics_source.sql",
  "20261128000015_war_soul_byok_raw_route_persistence.sql",
  "20261128000016_war_soul_byok_raw_publication_guards.sql",
  "20261128000017_war_soul_byok_raw_execution_queue.sql",
  "20261128000018_war_soul_byok_raw_result_publication.sql",
  "20261128000019_war_soul_submission_lookup.sql",
];
const EXPECTED_LEDGER_VERSION = "20261128000008";
const EXPECTED_LEDGER_COUNT = 189;

function target() {
  const suppliedRef = process.env.SUPABASE_PROJECT_REF;
  const expectedRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (suppliedRef !== PROJECT_REF || expectedRef !== PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!connectionString || !caFile) throw new Error("ADMIN_DATABASE_AND_CA_REQUIRED");
  const parsed = new URL(connectionString);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${PROJECT_REF}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${PROJECT_REF}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}

function bodyOf(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line) => line.trim()).filter(Boolean).filter((line) => !line.startsWith("--"));
  if (meaningful[0]?.toLowerCase() !== "begin;" || meaningful.at(-1)?.toLowerCase() !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_BOUNDARY_INVALID");
  }
  lines.splice(lines.findIndex((line) => line.trim().toLowerCase() === "commit;"), 1);
  lines.splice(lines.findIndex((line) => line.trim().toLowerCase() === "begin;"), 1);
  return lines.join("\n");
}

const { connectionString, caFile } = target();
const ca = await readFile(caFile, "utf8");
const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 10_000, application_name: "noitra-war-soul-quote-authority-qualification" });
let connected = false;
let transactionOpen = false;
try {
  await client.connect();
  connected = true;
  const before = await client.query(`select current_database() as database_name, current_user as database_role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration`);
  const baseline = before.rows[0];
  if (baseline.database_name !== "postgres" || baseline.database_role !== "postgres"
    || Number(baseline.server_version.split(".", 1)[0]) !== 17
    || Number(baseline.migration_count) !== EXPECTED_LEDGER_COUNT
    || baseline.latest_migration !== EXPECTED_LEDGER_VERSION) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");

  await client.query("begin");
  transactionOpen = true;
  await client.query("set local lock_timeout = '5s'; set local statement_timeout = '120s';");
  await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:war-soul-quote-authority-qualification',0))");
  for (const migration of MIGRATIONS) {
    await client.query(bodyOf(await readFile(resolve("supabase/migrations", migration), "utf8")));
  }

  const installed = await client.query(`select
    p.proowner = 'noitra_rpc_owner'::regrole as owner_ok,
    p.prosecdef as security_definer,
    p.proconfig @> array['search_path=""'] as empty_search_path,
    has_function_privilege('noitra_web','private.read_war_soul_byok_quote_authority(uuid,uuid,text,jsonb)','EXECUTE') as web_can_execute,
    not has_function_privilege('noitra_worker','private.read_war_soul_byok_quote_authority(uuid,uuid,text,jsonb)','EXECUTE') as worker_denied,
    not has_function_privilege('authenticated','private.read_war_soul_byok_quote_authority(uuid,uuid,text,jsonb)','EXECUTE') as authenticated_denied,
    p2.proowner = 'noitra_rpc_owner'::regrole as quote_owner_ok,
    p2.prosecdef as quote_security_definer,
    p2.proconfig @> array['search_path=""'] as quote_empty_search_path,
    has_function_privilege('noitra_web','private.create_live_war_soul_byok_quote_v2(uuid,uuid,jsonb,text,text)','EXECUTE') as quote_web_can_execute,
    not has_function_privilege('noitra_worker','private.create_live_war_soul_byok_quote_v2(uuid,uuid,jsonb,text,text)','EXECUTE') as quote_worker_denied,
    not has_function_privilege('authenticated','private.create_live_war_soul_byok_quote_v2(uuid,uuid,jsonb,text,text)','EXECUTE') as quote_authenticated_denied,
    p3.proowner = 'noitra_rpc_owner'::regrole as admission_owner_ok,
    p3.prosecdef as admission_security_definer,
    p3.proconfig @> array['search_path=""'] as admission_empty_search_path,
    has_function_privilege('noitra_web','private.admit_live_war_soul_byok_sealed_v2(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text)','EXECUTE') as admission_web_can_execute,
    not has_function_privilege('noitra_worker','private.admit_live_war_soul_byok_sealed_v2(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text)','EXECUTE') as admission_worker_denied,
    not has_function_privilege('authenticated','private.admit_live_war_soul_byok_sealed_v2(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text)','EXECUTE') as admission_authenticated_denied,
    pg_has_role('authenticated','noitra_web','MEMBER') as authenticated_member_of_web,
    pg_has_role('noitra_web','authenticated','MEMBER') as web_member_of_authenticated,
    position('e.kind = ''war_soul''' in pg_get_functiondef(p.oid)) > 0 as war_soul_entitlement,
    position('workRouteSelection' in pg_get_functiondef(p.oid)) = 0 as no_work_selection_pin,
    position('warSoulByokExecutionExposure' in pg_get_functiondef(p2.oid)) > 0 as war_soul_exposure_pinned,
    position('v_current_authority' in pg_get_functiondef(p3.oid)) > 0 as current_authority_rechecked,
    position('submission_keys' in pg_get_functiondef(p3.oid)) > 0 as idempotency_persisted,
    position('v_soul_lane' in pg_get_functiondef(p3.oid)) > 0 as raw_soul_lanes,
    position('schedule_assessment_pipeline' in pg_get_functiondef(p3.oid)) > 0 as assessment_scheduled
    from pg_proc p, pg_proc p2, pg_proc p3
    where p.oid='private.read_war_soul_byok_quote_authority(uuid,uuid,text,jsonb)'::regprocedure
      and p2.oid='private.create_live_war_soul_byok_quote_v2(uuid,uuid,jsonb,text,text)'::regprocedure
      and p3.oid='private.admit_live_war_soul_byok_sealed_v2(uuid,uuid,jsonb,jsonb,bytea,uuid,text,text,text,text)'::regprocedure`);
  if (!installed.rows[0] || Object.entries(installed.rows[0]).some(([key, value]) =>
    key.endsWith("_denied") || key === "owner_ok" || key === "security_definer" || key === "empty_search_path"
      || key === "web_can_execute" || key === "war_soul_entitlement" || key === "no_work_selection_pin"
      || key === "quote_owner_ok" || key === "quote_security_definer" || key === "quote_empty_search_path"
      || key === "quote_web_can_execute" || key === "quote_worker_denied" || key === "quote_authenticated_denied"
      || key === "war_soul_exposure_pinned"
      || key === "admission_owner_ok" || key === "admission_security_definer" || key === "admission_empty_search_path"
      || key === "admission_web_can_execute" || key === "admission_worker_denied" || key === "admission_authenticated_denied"
      || key === "current_authority_rechecked" || key === "idempotency_persisted" || key === "raw_soul_lanes"
      || key === "assessment_scheduled"
      ? value !== true : false)) {
    throw new Error(`AUTHORITY_BOUNDARY_POSTCONDITION_FAILED:${JSON.stringify(installed.rows[0] ?? null)}`);
  }
  const rawSource = await client.query(`select
    p.proowner = 'noitra_rpc_owner'::regrole as owner_ok,
    p.prosecdef as security_definer,
    p.proconfig @> array['search_path=""'] as empty_search_path,
    has_function_privilege('noitra_worker','private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)','EXECUTE') as worker_can_execute,
    not has_function_privilege('noitra_web','private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)','EXECUTE') as web_denied,
    not has_function_privilege('authenticated','private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)','EXECUTE') as authenticated_denied,
    position('read_war_soul_byok_quote_authority' in pg_get_functiondef(p.oid)) > 0 as war_soul_authority,
    position('warSoulByokExecutionExposure' in pg_get_functiondef(p.oid)) > 0 as war_soul_exposure,
    position('routeAdmissionPins,baseline,credentialHandleId' in pg_get_functiondef(p.oid)) > 0 as baseline_credential_pin,
    position('routeAuthoritySource,byokSources,0,requestedModelId' in pg_get_functiondef(p.oid)) > 0 as model_pin
    from pg_proc p where p.oid='private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure`);
  if (!rawSource.rows[0] || Object.values(rawSource.rows[0]).some((value) => value !== true)) {
    throw new Error(`RAW_SOURCE_BOUNDARY_POSTCONDITION_FAILED:${JSON.stringify(rawSource.rows[0] ?? null)}`);
  }
  const rawHandoff = await client.query(`select
    q.proowner = 'noitra_rpc_owner'::regrole as queue_owner_ok,
    q.prosecdef as queue_security_definer,
    q.proconfig @> array['search_path=""'] as queue_empty_search_path,
    has_function_privilege('noitra_worker','private.claim_work_byok_baseline_routing_job(uuid,integer)','EXECUTE') as worker_can_claim,
    not has_function_privilege('noitra_web','private.claim_work_byok_baseline_routing_job(uuid,integer)','EXECUTE') as web_claim_denied,
    position('war_soul_byok_baseline' in pg_get_functiondef(q.oid)) > 0 as war_soul_route_kind,
    e.proowner = 'noitra_rpc_owner'::regrole as economics_owner_ok,
    e.prosecdef as economics_security_definer,
    e.proconfig @> array['search_path=""'] as economics_empty_search_path,
    has_function_privilege('noitra_worker','private.read_work_byok_baseline_economics_source_v1(uuid,uuid,uuid,bigint)','EXECUTE') as worker_can_read_economics,
    not has_function_privilege('noitra_web','private.read_work_byok_baseline_economics_source_v1(uuid,uuid,uuid,bigint)','EXECUTE') as web_economics_denied,
    position('war_soul' in pg_get_functiondef(e.oid)) > 0 as war_soul_economics,
    x.proowner = 'noitra_rpc_owner'::regrole as enqueue_owner_ok,
    x.prosecdef as enqueue_security_definer,
    x.proconfig @> array['search_path=""'] as enqueue_empty_search_path,
    position('war_soul' in pg_get_functiondef(x.oid)) > 0 as war_soul_enqueue
    from pg_proc q, pg_proc e, pg_proc x
    where q.oid='private.claim_work_byok_baseline_routing_job(uuid,integer)'::regprocedure
      and e.oid='private.read_work_byok_baseline_economics_source_v1(uuid,uuid,uuid,bigint)'::regprocedure
      and x.oid='private.enqueue_work_byok_baseline_routing_job()'::regprocedure`);
  if (!rawHandoff.rows[0] || Object.values(rawHandoff.rows[0]).some((value) => value !== true)) {
    throw new Error(`RAW_HANDOFF_BOUNDARY_POSTCONDITION_FAILED:${JSON.stringify(rawHandoff.rows[0] ?? null)}`);
  }
  const persistedRoute = await client.query(`select
    p.proowner = 'noitra_rpc_owner'::regrole as persist_owner_ok,
    p.prosecdef as persist_security_definer,
    p.proconfig @> array['search_path=""'] as persist_empty_search_path,
    has_function_privilege('noitra_worker','private.persist_work_byok_baseline_route_selection_v1(uuid,uuid,uuid,bigint,jsonb)','EXECUTE') as worker_can_persist,
    not has_function_privilege('noitra_web','private.persist_work_byok_baseline_route_selection_v1(uuid,uuid,uuid,bigint,jsonb)','EXECUTE') as web_persist_denied,
    position('p_command->>''mode'' not in (''work'',''war_soul'')' in pg_get_functiondef(p.oid)) > 0 as mode_allowlist,
    position('v_input->>''mode'' is distinct from p_command->>''mode''' in pg_get_functiondef(p.oid)) > 0 as input_mode_bound,
    position('v_contract->>''mode'' is distinct from p_command->>''mode''' in pg_get_functiondef(p.oid)) > 0 as contract_mode_bound,
    position('p_command->>''mode'',''raw'',null' in pg_get_functiondef(p.oid)) > 0 as persisted_mode_dynamic,
    b.proowner = 'noitra_rpc_owner'::regrole as binding_guard_owner,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(b.oid)) > 0 as binding_guard_modes,
    position('baselineContract,mode' in pg_get_functiondef(b.oid)) > 0 as binding_contract_mode,
    c.proowner = 'noitra_rpc_owner'::regrole as class_guard_owner,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(c.oid)) > 0 as class_guard_modes,
    position('baselineContract,mode' in pg_get_functiondef(c.oid)) > 0 as class_contract_mode,
    (select count(*)=2 from pg_trigger t where t.tgname in ('route_binding_publication_guard','route_binding_data_class_evidence_guard') and t.tgenabled <> 'D') as publication_triggers_enabled
    from pg_proc p, pg_proc b, pg_proc c
    where p.oid='private.persist_work_byok_baseline_route_selection_v1(uuid,uuid,uuid,bigint,jsonb)'::regprocedure
      and b.oid='private.validate_route_binding_publication()'::regprocedure
      and c.oid='private.guard_route_binding_data_class_evidence_v1()'::regprocedure`);
  if (!persistedRoute.rows[0] || Object.values(persistedRoute.rows[0]).some((value) => value !== true)) {
    throw new Error(`RAW_PERSISTENCE_BOUNDARY_POSTCONDITION_FAILED:${JSON.stringify(persistedRoute.rows[0] ?? null)}`);
  }
  const executionQueue = await client.query(`select
    q.proowner = 'noitra_rpc_owner'::regrole as queue_owner,
    q.prosecdef as queue_security_definer,
    q.proconfig @> array['search_path=""'] as queue_empty_search_path,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(q.oid)) > 0 as queue_raw_modes,
    position('baselineContract,mode' in pg_get_functiondef(q.oid)) > 0 as queue_contract_mode,
    n.proowner = 'noitra_rpc_owner'::regrole as node_reader_owner,
    n.prosecdef as node_reader_security_definer,
    n.proconfig @> array['search_path=""'] as node_reader_empty_search_path,
    has_function_privilege('noitra_worker','private.read_execution_node_job(uuid,uuid,uuid,bigint)','EXECUTE') as worker_can_read_node,
    not has_function_privilege('noitra_web','private.read_execution_node_job(uuid,uuid,uuid,bigint)','EXECUTE') as web_node_denied,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(n.oid)) > 0 as node_raw_modes,
    p.proowner = 'noitra_rpc_owner'::regrole as permit_owner,
    p.prosecdef as permit_security_definer,
    p.proconfig @> array['search_path=""'] as permit_empty_search_path,
    position('mode'' in (''work'',''war_soul'')' in pg_get_functiondef(p.oid)) > 0 as permit_raw_branch,
    position('v_baseline->>''mode'' is distinct from v_decision.mode' in pg_get_functiondef(p.oid)) > 0 as permit_contract_mode,
    i.proowner = 'noitra_rpc_owner'::regrole as identity_owner,
    i.prosecdef as identity_security_definer,
    i.proconfig @> array['search_path=""'] as identity_empty_search_path,
    has_function_privilege('noitra_worker','private.read_execution_model_identity_source(uuid,uuid,uuid,bigint)','EXECUTE') as worker_can_read_identity,
    position('decision.mode in (''work'',''war_soul'')' in pg_get_functiondef(i.oid)) > 0 as identity_raw_modes,
    c.proowner = 'noitra_rpc_owner'::regrole as consume_owner,
    c.prosecdef as consume_security_definer,
    c.proconfig @> array['search_path=""'] as consume_empty_search_path,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(c.oid)) > 0 as consume_raw_modes,
    position('baselineContract,mode' in pg_get_functiondef(c.oid)) > 0 as consume_contract_mode
    from pg_proc q,pg_proc n,pg_proc p,pg_proc i,pg_proc c
    where q.oid='private.queue_execution_nodes_from_route_outbox()'::regprocedure
      and n.oid='private.read_execution_node_job(uuid,uuid,uuid,bigint)'::regprocedure
      and p.oid='private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure
      and i.oid='private.read_execution_model_identity_source(uuid,uuid,uuid,bigint)'::regprocedure
      and c.oid='private.consume_execution_send_permit(uuid,uuid,uuid,bigint,uuid,uuid,text)'::regprocedure`);
  if (!executionQueue.rows[0] || Object.values(executionQueue.rows[0]).some((value) => value !== true)) {
    throw new Error(`RAW_EXECUTION_BOUNDARY_POSTCONDITION_FAILED:${JSON.stringify(executionQueue.rows[0] ?? null)}`);
  }
  const rawPublication = await client.query(`select
    g.proowner = 'noitra_rpc_owner'::regrole as result_guard_owner,
    g.prosecdef as result_guard_security_definer,
    g.proconfig @> array['search_path=""'] as result_guard_empty_search_path,
    position('run.kind in (''work'',''war_soul'')' in pg_get_functiondef(g.oid)) > 0 as run_modes,
    position('routeAuthoritySource,byokSources,0,bindingId' in pg_get_functiondef(g.oid)) > 0 as war_soul_route_pinned,
    position('binding.binding_body->>''mode''=run.kind' in pg_get_functiondef(g.oid)) > 0 as binding_mode_pinned,
    position('decision.mode=run.kind' in pg_get_functiondef(g.oid)) > 0 as decision_mode_pinned,
    position('read_byok_route_authority_source' in pg_get_functiondef(g.oid)) > 0 as current_authority_rechecked,
    p.proowner = 'noitra_rpc_owner'::regrole as result_publisher_owner,
    p.prosecdef as result_publisher_security_definer,
    p.proconfig @> array['search_path=""'] as result_publisher_empty_search_path,
    has_function_privilege('noitra_worker','private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)','EXECUTE') as worker_can_publish,
    not has_function_privilege('noitra_web','private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)','EXECUTE') as web_publisher_denied,
    position('v_run.kind not in (''work'',''war_soul'')' in pg_get_functiondef(p.oid)) > 0 as publisher_run_modes
    from pg_proc g,pg_proc p
    where g.oid='private.validate_evaluated_lane_result_publication()'::regprocedure
      and p.oid='private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure`);
  if (!rawPublication.rows[0] || Object.values(rawPublication.rows[0]).some((value) => value !== true)) {
    throw new Error(`RAW_PUBLICATION_BOUNDARY_POSTCONDITION_FAILED:${JSON.stringify(rawPublication.rows[0] ?? null)}`);
  }
  const submissionLookup = await client.query(`select
    p.proowner='noitra_rpc_owner'::regrole as owner_ok,
    p.prosecdef as security_definer,
    p.proconfig @> array['search_path=""'] as empty_search_path,
    has_function_privilege('noitra_web','private.find_war_soul_submission(uuid,uuid,text)','EXECUTE') as web_can_execute,
    not has_function_privilege('noitra_worker','private.find_war_soul_submission(uuid,uuid,text)','EXECUTE') as worker_denied,
    not has_function_privilege('authenticated','private.find_war_soul_submission(uuid,uuid,text)','EXECUTE') as authenticated_denied,
    position('s.operation=''war_soul''' in pg_get_functiondef(p.oid))>0 as mode_scoped,
    position('m.state=''active''' in pg_get_functiondef(p.oid))>0 as active_membership_required
    from pg_proc p where p.oid='private.find_war_soul_submission(uuid,uuid,text)'::regprocedure`);
  if (!submissionLookup.rows[0] || Object.values(submissionLookup.rows[0]).some((value) => value !== true)) {
    throw new Error(`WAR_SOUL_SUBMISSION_LOOKUP_BOUNDARY_POSTCONDITION_FAILED:${JSON.stringify(submissionLookup.rows[0] ?? null)}`);
  }
  await client.query("set local role noitra_rpc_owner");
  await client.query("savepoint war_soul_lookup_probe");
  try {
    await client.query("select private.find_war_soul_submission(null,null,null)");
    throw new Error("WAR_SOUL_INVALID_LOOKUP_WAS_ACCEPTED");
  } catch (error) {
    if (error.message === "WAR_SOUL_INVALID_LOOKUP_WAS_ACCEPTED" || error.code !== "P0001") throw error;
  }
  await client.query("rollback to savepoint war_soul_lookup_probe");
  await client.query("release savepoint war_soul_lookup_probe");
  const probes = [
    "select private.read_war_soul_byok_quote_authority(null,null,null,null)",
    "select private.create_live_war_soul_byok_quote_v2(null,null,null,null,null)",
    "select private.read_war_soul_byok_execution_exposure_policy(null)",
    "select private.admit_live_war_soul_byok_sealed_v2(null,null,null,null,null,null,null,null,null,null)",
    "select private.read_work_byok_baseline_route_source_v1(null,null,null,null)",
    "select private.claim_work_byok_baseline_routing_job(null,null)",
    "select private.read_work_byok_baseline_economics_source_v1(null,null,null,null)",
    "select private.persist_work_byok_baseline_route_selection_v1(null,null,null,null,null)",
    "select private.publish_work_byok_raw_answer(null,null,null,null,null,null)",
  ];
  for (const [index, sql] of probes.entries()) {
    const savepoint = `war_soul_probe_${index}`;
    await client.query(`savepoint ${savepoint}`);
    try {
      await client.query(sql);
      throw new Error("INVALID_REQUEST_WAS_ACCEPTED");
    } catch (error) {
      if (error.message === "INVALID_REQUEST_WAS_ACCEPTED" || error.code !== "P0001") throw error;
    }
    await client.query(`rollback to savepoint ${savepoint}`);
    await client.query(`release savepoint ${savepoint}`);
  }

  await client.query("rollback");
  transactionOpen = false;
  const after = await client.query(`select
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    to_regprocedure('private.read_war_soul_byok_quote_authority(uuid,uuid,text,jsonb)') is null as function_rolled_back,
    position('read_war_soul_byok_quote_authority' in pg_get_functiondef(
      'private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure)) = 0 as raw_source_rolled_back,
    position('war_soul_byok_baseline' in pg_get_functiondef(
      'private.claim_work_byok_baseline_routing_job(uuid,integer)'::regprocedure)) = 0 as raw_queue_rolled_back,
    position('war_soul' in pg_get_functiondef(
      'private.read_work_byok_baseline_economics_source_v1(uuid,uuid,uuid,bigint)'::regprocedure)) = 0 as raw_economics_rolled_back,
    position('p_command->>''mode'' not in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.persist_work_byok_baseline_route_selection_v1(uuid,uuid,uuid,bigint,jsonb)'::regprocedure)) = 0 as raw_persist_rolled_back,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.validate_route_binding_publication()'::regprocedure)) = 0 as raw_binding_guard_rolled_back,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.guard_route_binding_data_class_evidence_v1()'::regprocedure)) = 0 as raw_class_guard_rolled_back,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.queue_execution_nodes_from_route_outbox()'::regprocedure)) = 0 as raw_execution_queue_rolled_back,
    position('mode'' in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure)) = 0 as raw_send_permit_rolled_back,
    position('decision.mode in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.read_execution_model_identity_source(uuid,uuid,uuid,bigint)'::regprocedure)) = 0 as raw_identity_rolled_back,
    position('v_decision.mode not in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.consume_execution_send_permit(uuid,uuid,uuid,bigint,uuid,uuid,text)'::regprocedure)) = 0 as raw_consume_rolled_back,
    position('run.kind in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.validate_evaluated_lane_result_publication()'::regprocedure)) = 0 as raw_publication_guard_rolled_back,
    position('v_run.kind not in (''work'',''war_soul'')' in pg_get_functiondef(
      'private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure)) = 0 as raw_publisher_rolled_back,
    to_regprocedure('private.find_war_soul_submission(uuid,uuid,text)') is null as war_soul_lookup_rolled_back`);
  if (Number(after.rows[0]?.migration_count) !== EXPECTED_LEDGER_COUNT || after.rows[0]?.function_rolled_back !== true
    || after.rows[0]?.raw_source_rolled_back !== true || after.rows[0]?.raw_queue_rolled_back !== true
    || after.rows[0]?.raw_economics_rolled_back !== true || after.rows[0]?.raw_persist_rolled_back !== true
    || after.rows[0]?.raw_binding_guard_rolled_back !== true || after.rows[0]?.raw_class_guard_rolled_back !== true
    || after.rows[0]?.raw_execution_queue_rolled_back !== true || after.rows[0]?.raw_send_permit_rolled_back !== true
    || after.rows[0]?.raw_identity_rolled_back !== true || after.rows[0]?.raw_consume_rolled_back !== true
    || after.rows[0]?.raw_publication_guard_rolled_back !== true || after.rows[0]?.raw_publisher_rolled_back !== true
    || after.rows[0]?.war_soul_lookup_rolled_back !== true) {
    throw new Error("ROLLBACK_POSTCONDITION_FAILED");
  }
  console.info(`qualified-and-rolled-back ${MIGRATIONS.join(",")}; hosted ledger unchanged at ${EXPECTED_LEDGER_VERSION}`);
} catch (error) {
  if (transactionOpen) {
    try { await client.query("rollback"); } catch { /* preserve the qualification failure */ }
  }
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN";
  const message = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
    ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 300).trim() : "";
  console.error(`qualification-failed ${code} ${message}`);
  process.exitCode = 1;
} finally {
  if (connected) await client.end();
}
