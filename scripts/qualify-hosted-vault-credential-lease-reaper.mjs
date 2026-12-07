import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 175;
const BASELINE_VERSION = "20261127000012";
const VERSION = "20261127000013";
const MIGRATION = `supabase/migrations/${VERSION}_vault_credential_lease_reaper.sql`;
const RPC = "private.expire_execution_vault_credential_leases_v1(integer)";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}

async function main() {
  const { urlText, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  if (!migration.trim()) fail("MIGRATION_FILE_EMPTY");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-vault-credential-lease-reaper-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect";
    await client.connect(); connected = true;
    phase = "baseline_check";
    const baseline = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as rpc_absent`, [RPC]);
    const before = baseline.rows[0];
    if (before?.db !== "postgres" || before.role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.rpc_absent !== true) fail("HOSTED_BASELINE_MISMATCH");

    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "migration_rollback_qualification";
    await client.query(migration);
    const privilege = await client.query(`select
      to_regprocedure($1) is not null as rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      pg_catalog.pg_get_functiondef(to_regprocedure($1)) as rpc_definition,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_exec,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
      not has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') as scanner_denied,
      not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as auth_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_function_privilege('public',$1,'EXECUTE') as public_denied`, [RPC]);
    const privilegeFlags = Object.entries(privilege.rows[0] ?? {}).filter(([key]) => key !== "rpc_definition").map(([, value]) => value);
    if (privilegeFlags.some((value) => value !== true)) fail("MIGRATION_PRIVILEGE_CHECK_FAILED");
    const definition = privilege.rows[0]?.rpc_definition;
    if (typeof definition !== "string" || !/for\s+update\s+skip\s+locked/iu.test(definition)
      || !/limit\s+p_batch_size/iu.test(definition) || !/state\s*=\s*'expired'/iu.test(definition)
      || /\bvault\s*\./iu.test(definition)) fail("REAPER_DEFINITION_CHECK_FAILED");

    phase = "rollback_check";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as rpc_absent`, [RPC]);
    if (Number(after.rows[0].migration_count) !== BASELINE_COUNT || after.rows[0].latest_version !== BASELINE_VERSION
      || after.rows[0].rpc_absent !== true) fail("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: before.server_version,
      baselineMigrationCount: BASELINE_COUNT, boundedReaperDefinition: true, workerOnlyExecutionGrant: true,
      transactionRolledBack: true, migrationCountUnchanged: true })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* close transaction before disconnect */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z_]{1,32}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "VAULT_CREDENTIAL_LEASE_REAPER_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
