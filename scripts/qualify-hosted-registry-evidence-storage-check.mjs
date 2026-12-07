import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const expectedProjectRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
const migrationPath = "supabase/migrations/20261127000011_registry_evidence_storage_access_check.sql";
let phase = "target_validation";

async function main() {
  if (typeof projectRef !== "string" || !/^[a-z0-9]{20}$/u.test(projectRef) || expectedProjectRef !== projectRef
    || !connectionString || !caFile) throw new Error("HOSTED_TARGET_CONFIGURATION_INVALID");
  const parsedUrl = new URL(connectionString);
  const username = decodeURIComponent(parsedUrl.username).toLowerCase();
  if ((parsedUrl.protocol !== "postgres:" && parsedUrl.protocol !== "postgresql:") || parsedUrl.pathname !== "/postgres"
    || !(parsedUrl.hostname === `db.${projectRef}.supabase.co`
      || parsedUrl.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${projectRef}`)) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(migrationPath, "utf8");
  const body = source.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  if (body === source || !source.endsWith("commit;\n")) throw new Error("MIGRATION_TRANSACTION_ENVELOPE_INVALID");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-registry-evidence-storage-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    phase = "baseline_check";
    const baseline = await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    const row = baseline.rows[0];
    if (row.database_name !== "postgres" || row.database_role !== "postgres"
      || Number(String(row.server_version).split(".", 1)[0]) !== 17 || Number(row.migration_count) !== 173
      || row.latest_version !== "20261127000010") throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    await client.query("begin");
    transactionOpen = true;
    const definitionEnd = body.indexOf("$$;");
    if (definitionEnd < 0) throw new Error("MIGRATION_FUNCTION_BOUNDARY_INVALID");
    phase = "create_function";
    await client.query(body.slice(0, definitionEnd + 3));
    const rest = body.slice(definitionEnd + 3).split(";").map((statement) => statement.trim()).filter(Boolean);
    for (const statement of rest) {
      phase = statement.startsWith("alter function") ? "assign_function_owner"
        : statement.startsWith("revoke all") ? "revoke_function_grants"
          : statement.startsWith("grant execute") ? "grant_worker_execution" : "unexpected_migration_statement";
      if (phase === "unexpected_migration_statement") throw new Error("MIGRATION_STATEMENT_UNEXPECTED");
      await client.query(statement);
    }
    phase = "assert_role_grants";
    const result = await client.query(`select
      pg_catalog.pg_get_userbyid(p.proowner) as function_owner,
      has_function_privilege('noitra_worker','private.assert_registry_evidence_storage_access_v1()','EXECUTE') as worker_can_execute,
      has_function_privilege('noitra_web','private.assert_registry_evidence_storage_access_v1()','EXECUTE') as web_can_execute,
      has_function_privilege('authenticated','private.assert_registry_evidence_storage_access_v1()','EXECUTE') as authenticated_can_execute,
      (select c.relrowsecurity and not exists (
        select 1 from pg_catalog.pg_policies pp where pp.schemaname='storage' and pp.tablename='objects'
          and pp.permissive='PERMISSIVE' and pp.roles && array['public','anon','authenticated']::name[]
      ) from pg_catalog.pg_class c where c.oid=pg_catalog.to_regclass('storage.objects')) as storage_policy_ready
      from pg_catalog.pg_proc p where p.oid='private.assert_registry_evidence_storage_access_v1()'::regprocedure`);
    const verified = result.rows[0];
    if (!verified || verified.function_owner !== "postgres" || verified.worker_can_execute !== true
      || verified.web_can_execute !== false || verified.authenticated_can_execute !== false || verified.storage_policy_ready !== true) {
      throw new Error("REGISTRY_EVIDENCE_STORAGE_CHECK_QUALIFICATION_FAILED");
    }
    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select count(*)::integer as migration_count
      from supabase_migrations.schema_migrations`);
    if (Number(after.rows[0]?.migration_count) !== 173) throw new Error("QUALIFICATION_ROLLBACK_BASELINE_CHANGED");
    process.stdout.write(`${JSON.stringify({ projectRef, baselineMigrationCount: 173,
      functionOwner: verified.function_owner, workerCanExecute: verified.worker_can_execute,
      webCanExecute: verified.web_can_execute, authenticatedCanExecute: verified.authenticated_can_execute,
      storagePolicyCheck: verified.storage_policy_ready, rollbackVerified: true })}\n`);
  } catch (error) {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* Preserve original error. */ } }
    throw error;
  } finally {
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : "HOSTED_REGISTRY_EVIDENCE_STORAGE_QUALIFICATION_FAILED";
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^\d{5}$/u.test(error.code) ? error.code : undefined;
  process.stderr.write(`${phase}:${message}${code ? `:${code}` : ""}\n`);
  process.exitCode = 1;
});
