import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const expectedProjectRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
const adminUrl = process.env.SUPABASE_DB_ADMIN_URL;
const caFile = process.env.NOITRA_DB_SSL_CA_FILE;

function validateTarget() {
  if (typeof projectRef !== "string" || !/^[a-z0-9]{20}$/u.test(projectRef)
    || expectedProjectRef !== projectRef) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (typeof adminUrl !== "string" || adminUrl.length === 0) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (typeof caFile !== "string" || caFile.length === 0) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const parsed = new URL(adminUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:")
    || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${projectRef}.supabase.co`
      || parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${projectRef}`)) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
}

let stage = "configuration";

async function main() {
  validateTarget();
  stage = "certificate";
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString: adminUrl,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-hosted-route-registry-audit" });
  let connected = false;
  try {
    stage = "connection";
    await client.connect();
    connected = true;
    stage = "inventory_query";
    const result = await client.query(`
      select current_database() as database_name, current_user as database_role,
        current_setting('server_version') as server_version,
        (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
        (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
        (select count(*)::integer from auth.users where email_confirmed_at is not null) as confirmed_auth_user_count,
        (select count(*)::integer from public.workspaces where state = 'active') as active_workspace_count,
        (select count(*)::integer from public.memberships where state = 'active' and role = 'owner') as active_owner_membership_count,
        (select count(*)::integer from public.jobs where state in ('ready','leased')) as pending_fixture_job_count,
        (select count(*)::integer from private.execution_node_jobs where state in ('ready','leased','recovery_required')) as pending_execution_node_job_count,
        (select count(*)::integer from private.execution_plan_instances) as execution_plan_instance_count,
        (select count(*)::integer from private.execution_node_route_jobs where state in ('waiting','ready','leased','recovery_required')) as pending_node_route_job_count,
        (select count(*)::integer from private.byok_route_approval_requests) as byok_route_approval_request_count,
        (select count(*)::integer from private.routing_jobs where state in ('ready','leased')) as pending_routing_job_count,
        (select count(*)::integer from private.intake_jobs where state in ('ready','leased')) as pending_intake_job_count,
        (select count(*)::integer from private.upload_attempts where state = 'prepared') as prepared_upload_recovery_count,
        (select count(*)::integer from private.intake_storage_deletions where state in ('ready','leased')) as pending_storage_deletion_count,
        (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p
          where p.oid = pg_catalog.to_regprocedure('private.claim_routing_job(uuid,integer)')) as claim_routing_job_owner,
        (select pg_catalog.pg_get_userbyid(c.relowner) from pg_catalog.pg_class c
          where c.oid = 'public.jobs'::regclass) as jobs_table_owner,
        has_table_privilege('noitra_rpc_owner','public.jobs','TRIGGER') as rpc_owner_can_trigger_jobs,
        (select count(*)::integer from public.registry_providers) as provider_count,
        (select count(*)::integer from public.registry_source_manifests) as registry_source_manifest_count,
        (select count(*)::integer from public.registry_source_manifests where approval_state = 'approved') as approved_registry_source_manifest_count,
        (select count(*)::integer from public.registry_observations) as registry_observation_count,
        (select count(*)::integer from public.registry_observations where coverage_status = 'complete') as complete_registry_observation_count,
        (select count(*)::integer from public.registry_model_inventory_candidates) as registry_model_inventory_candidate_count,
        (select count(*)::integer from public.registry_model_inventory_candidates c
          join public.registry_scan_completions s on s.sync_job_id=c.sync_job_id and s.scan_fence=c.scan_fence)
          as completed_scan_model_inventory_candidate_count,
        (select count(*)::integer from public.registry_model_identity_reviews) as registry_model_identity_review_count,
        to_regprocedure('private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)') is not null
          as owner_model_identity_list_rpc_present,
        to_regprocedure('private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)') is not null
          as owner_model_identity_review_rpc_present,
        (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p
          where p.oid=pg_catalog.to_regprocedure('private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)'))
          as owner_model_identity_list_rpc_owner,
        has_function_privilege('noitra_web','private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)','EXECUTE')
          as owner_model_identity_web_list_execute,
        has_function_privilege('noitra_web','private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)','EXECUTE')
          as owner_model_identity_web_review_execute,
        not has_function_privilege('noitra_worker','private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)','EXECUTE')
          as owner_model_identity_worker_denied,
        not has_function_privilege('authenticated','private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)','EXECUTE')
          as owner_model_identity_browser_denied,
        not has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT')
          as owner_model_identity_web_direct_read_denied,
        (select count(*)::integer from public.registry_openrouter_route_fact_candidates) as openrouter_route_fact_candidate_count,
        to_regclass('public.registry_openrouter_route_fact_candidates') is not null as openrouter_route_fact_candidate_table_present,
        (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_openrouter_route_fact_candidates'::regclass)
          as openrouter_route_fact_candidate_rls_enabled,
        to_regprocedure('private.record_registry_openrouter_route_fact_candidates_v1(uuid,uuid,bigint,jsonb)') is not null
          as openrouter_route_fact_record_rpc_present,
        (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p
          where p.oid=pg_catalog.to_regprocedure('private.record_registry_openrouter_route_fact_candidates_v1(uuid,uuid,bigint,jsonb)'))
          as openrouter_route_fact_record_rpc_owner,
        has_function_privilege('noitra_worker','private.record_registry_openrouter_route_fact_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE')
          as openrouter_route_fact_worker_execute,
        has_function_privilege('noitra_registry_scanner','private.record_registry_openrouter_route_fact_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE')
          as openrouter_route_fact_scanner_execute,
        not has_function_privilege('noitra_web','private.record_registry_openrouter_route_fact_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE')
          as openrouter_route_fact_web_denied,
        not has_table_privilege('noitra_worker','public.registry_openrouter_route_fact_candidates','SELECT')
          as openrouter_route_fact_worker_direct_read_denied,
        not has_table_privilege('noitra_worker','public.registry_openrouter_route_fact_candidates','INSERT')
          as openrouter_route_fact_worker_direct_write_denied,
        (select count(*)::integer from public.registry_sync_jobs where state in ('ready','leased')) as pending_registry_sync_job_count,
        (select coalesce(jsonb_agg(jsonb_build_object('id',j.id,'state',j.state,'attempts',j.attempts,'lastErrorCode',j.last_error_code,
          'slotAt',j.slot_at,'createdAtUtc',j.created_at,'updatedAtUtc',j.updated_at,
          'events',(select coalesce(jsonb_agg(jsonb_build_object('event',e.event_type,'reasonCode',e.reason_code,'atUtc',e.created_at)
            order by e.created_at,e.id),'[]'::jsonb) from public.registry_sync_events e where e.sync_job_id=j.id))
          order by j.created_at), '[]'::jsonb) from public.registry_sync_jobs j) as registry_sync_job_states,
        (select count(*)::integer from public.registry_provider_partitions where completeness = 'complete') as complete_provider_partition_count,
        (select count(*)::integer from public.registry_partition_deployments where selection_state = 'eligible') as eligible_partition_deployment_count,
        (select count(*)::integer from public.credential_handles) as credential_handle_count,
        (select count(*)::integer from public.credential_handles where state = 'active') as active_credential_handle_count,
        (select count(*)::integer from public.credential_handles where state = 'active' and provider_verified_at is not null) as provider_verified_credential_count,
        (select count(*)::integer from private.byok_credential_models) as account_model_count,
        (select count(*)::integer from public.provider_model_identities) as model_identity_count,
        (select count(*)::integer from public.catalog_snapshots) as catalog_snapshot_count,
        (select count(*)::integer from public.deployment_revisions where registry_provider_id is not null) as registered_deployment_count,
        (select count(*)::integer from public.registry_endpoint_configs where approval_state = 'approved') as approved_endpoint_count,
        (select count(*)::integer from public.registry_capability_revisions where state = 'active') as active_capability_revision_count,
        (select count(*)::integer from public.tariff_revisions where expires_at > statement_timestamp()) as unexpired_tariff_revision_count,
        (select count(*)::integer from public.route_controls where enabled) as enabled_route_control_count,
        (select count(*)::integer from public.registry_credential_entitlements) as credential_entitlement_count,
        (select count(*)::integer from public.registry_effective_route_bindings) as effective_byok_binding_count,
        (select count(*)::integer from public.policy_revisions where state = 'approved') as approved_policy_count,
        (select count(*)::integer from private.planning_catalog_revisions) as planning_catalog_revision_count,
        (select count(*)::integer from private.planning_catalog_live_status where status = 'active') as active_planning_catalog_count,
        (select count(*)::integer from private.planning_schema_revisions) as planning_schema_revision_count,
        (select count(*)::integer from private.planning_schema_revisions where approval_state = 'approved') as approved_planning_schema_count,
        (select count(*)::integer from private.planning_recipe_revisions) as planning_recipe_revision_count,
        (select count(*)::integer from private.planning_recipe_revisions where approval_state = 'approved') as approved_planning_recipe_count,
        (select count(*)::integer from private.planning_recipe_live_status where status = 'active') as active_planning_recipe_count,
        (select count(*)::integer from private.planning_recipe_step_revisions) as planning_recipe_step_count,
        (select count(*)::integer from private.planning_template_revisions) as planning_template_revision_count,
        (select count(*)::integer from private.planning_template_revisions where approval_state = 'approved') as approved_planning_template_count,
        (select count(*)::integer from private.planning_template_live_status where status = 'active') as active_planning_template_count,
        (select count(*)::integer from private.planning_jobs) as planning_job_count,
        (select count(*)::integer from private.plan_decisions) as plan_decision_count,
        (select count(*)::integer from private.plan_candidates) as plan_candidate_count
    `);
    const inventory = result.rows[0];
    if (inventory.database_name !== "postgres" || inventory.database_role !== "postgres"
      || Number(inventory.server_version.split(".", 1)[0]) < 17) {
      throw new Error("HOSTED_POSTGRES_17_ADMIN_CONNECTION_REQUIRED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef, inventory,
      routeRegistryPopulated: Number(inventory.catalog_snapshot_count) > 0
        && Number(inventory.complete_provider_partition_count) > 0
        && Number(inventory.eligible_partition_deployment_count) > 0
        && Number(inventory.registered_deployment_count) > 0
        && Number(inventory.approved_endpoint_count) > 0
        && Number(inventory.active_capability_revision_count) > 0
        && Number(inventory.unexpired_tariff_revision_count) > 0
        && Number(inventory.enabled_route_control_count) > 0
        && Number(inventory.approved_policy_count) > 0,
      note: "Inventory only; nonzero counts do not establish route eligibility or release readiness." })}\n`);
  } finally {
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "";
  const databaseCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code)
    ? error.code : null;
  const platformCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string"
    && ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "EACCES"].includes(error.code)
    ? error.code : null;
  const code = /^[A-Z][A-Z0-9_]{0,100}$/u.test(message) ? message
    : databaseCode ? `HOSTED_ROUTE_REGISTRY_SQL_${databaseCode}`
      : platformCode ? `HOSTED_ROUTE_REGISTRY_${platformCode}` : "HOSTED_ROUTE_REGISTRY_AUDIT_FAILED";
  process.stderr.write(`${code} stage=${stage}\n`);
  process.exitCode = 1;
});
