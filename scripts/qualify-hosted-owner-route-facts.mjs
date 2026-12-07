import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261127000017";
const BASELINE_COUNT = 179;
const BASELINE_VERSION = "20261127000016";
const MIGRATION = `supabase/migrations/${VERSION}_owner_authenticated_openrouter_route_facts.sql`;
const RPC = "private.list_registry_openrouter_route_facts_for_owner_v1(uuid,uuid)";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || !connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432")) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const migration = (await readFile(MIGRATION, "utf8"))
    .replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-owner-route-facts-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect"; await client.connect(); connected = true;
    const baseline = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as rpc_missing`, [RPC]);
    const base = baseline.rows[0];
    if (base.role !== "postgres" || Number(String(base.server_version).split(".", 1)[0]) !== 17
      || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION
      || base.rpc_missing !== true) fail("HOSTED_BASELINE_MISMATCH");

    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "migration_rollback_qualification"; await client.query(migration);

    phase = "privilege_boundary_check";
    const acl = await client.query(`select
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as owner_is_rpc_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_allowed,
      has_function_privilege('postgres',$1,'EXECUTE') as postgres_allowed,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_candidates','SELECT') as web_table_read_denied`, [RPC]);
    if (Object.values(acl.rows[0] ?? {}).some((value) => value !== true)) fail("PRIVILEGE_BOUNDARY_FAILED");

    phase = "active_owner_projection_check";
    const owner = await client.query(`select membership.user_id,membership.workspace_id from public.memberships membership
      join public.workspaces workspace on workspace.id=membership.workspace_id
      join auth.users account on account.id=membership.user_id
      where membership.role='owner' and membership.state='active' and workspace.state='active'
        and account.email_confirmed_at is not null order by membership.created_at limit 1`);
    if (owner.rows.length !== 1) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
    const projection = await client.query(`select private.list_registry_openrouter_route_facts_for_owner_v1($1::uuid,$2::uuid) as facts`,
      [owner.rows[0].user_id, owner.rows[0].workspace_id]);
    const facts = projection.rows[0]?.facts;
    if (facts?.schemaVersion !== 1 || facts.workspaceId !== owner.rows[0].workspace_id || facts.status !== "available"
      || facts.scan?.candidateCount !== 477 || facts.entries?.length !== 477 || facts.routeAuthorityGranted !== false
      || facts.entries.some((entry) => !entry.modelId || !entry.candidateDigest || !entry.facts || !Array.isArray(entry.evidence))) {
      fail("OWNER_ROUTE_FACT_PROJECTION_INVALID");
    }

    phase = "nonowner_denial_check";
    let denied = false;
    try { await client.query(`select private.list_registry_openrouter_route_facts_for_owner_v1($1::uuid,$2::uuid)`,
      ["00000000-0000-4000-8000-000000000000", owner.rows[0].workspace_id]); }
    catch (error) { denied = error instanceof Error && error.message.includes("REGISTRY_REVIEW_FORBIDDEN"); }
    if (!denied) fail("NONOWNER_ACCESS_NOT_DENIED");

    await client.query("rollback"); transactionOpen = false;
    process.stdout.write(`${JSON.stringify({ qualified: true, migration: VERSION, ownerCandidateCount: facts.entries.length,
      sourceBound: true, routeAuthorityGranted: false, nonownerDenied: true, webDirectReadDenied: true, changesRolledBack: true })}\n`);
  } catch (error) {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve failure */ } }
    throw error;
  } finally { if (connected) await client.end(); }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${message ?? code ?? "OWNER_ROUTE_FACT_QUALIFICATION_FAILED"}:${phase}\n`);
  process.exitCode = 1;
});
