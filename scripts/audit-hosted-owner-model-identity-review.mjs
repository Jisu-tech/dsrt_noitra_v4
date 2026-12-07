import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";

function configuration() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  if (url.pathname !== "/postgres" || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}` || url.port !== "5432") {
    throw new Error("DATABASE_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

async function main() {
  const config = configuration();
  const ca = await readFile(config.caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_INVALID");
  const client = new Client({ connectionString: config.connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-owner-model-identity-review-audit" });
  try {
    await client.connect();
    const result = await client.query(`with owner_workspace as materialized (
      select membership.user_id as actor_id, membership.workspace_id
        from public.memberships membership join public.workspaces workspace on workspace.id=membership.workspace_id
       where membership.role='owner' and membership.state='active' and workspace.state='active'
       order by membership.created_at, membership.workspace_id limit 1
    ), review as materialized (
      select private.list_registry_model_identity_candidates_for_owner_v1(
        owner_workspace.actor_id,owner_workspace.workspace_id) as body from owner_workspace
    )
    select current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      exists(select 1 from supabase_migrations.schema_migrations where version='20261130000006')
        as model_identity_review_migration_present,
      body->>'status' as review_status,
      (body->'scan'->>'candidateCount')::integer as scan_candidate_count,
      jsonb_array_length(body->'entries') as returned_entry_count,
      body->'scan'->>'sourceKey' as source_key,
      body->'scan'->>'candidateSetDigest' as candidate_set_digest,
      body->>'routeAuthorityGranted' as route_authority_granted
      from review`);
    const row = result.rows[0];
    if (!row || Number(row.migration_count) < 211 || row.latest_migration < "20261130000006"
      || row.model_identity_review_migration_present !== true
      || row.review_status !== "pending" || row.scan_candidate_count !== row.returned_entry_count
      || row.source_key !== "openrouter.public-models"
      || row.route_authority_granted !== "false") {
      process.stderr.write(`audit-facts ${JSON.stringify(row ?? {})}\n`);
      throw new Error("OWNER_REVIEW_READINESS_MISMATCH");
    }
    process.stdout.write(JSON.stringify({ projectRef: REF, serverVersion: row.server_version,
      migrationCount: row.migration_count, latestMigration: row.latest_migration, sourceKey: row.source_key,
      reviewStatus: row.review_status, candidateCount: row.scan_candidate_count,
      returnedEntries: row.returned_entry_count, candidateSetDigestPresent: /^[0-9a-f]{64}$/u.test(row.candidate_set_digest ?? ""),
      routeAuthorityGranted: false, routeDispatchEnabled: false }) + "\n");
  } finally { await client.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message) ? error.message : "OWNER_IDENTITY_REVIEW_AUDIT_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
