import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const expectedProjectRef = "moikmkmowvizespxikas";
const expectedLedgerCount = 163;
const expectedLedgerVersion = "20261126000031";
const migrationName = "20261127000001_byok_route_review_queue_operator.sql";
const functionSignature = "private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)";

function validateTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmedRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== expectedProjectRef || confirmedRef !== expectedProjectRef) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (typeof databaseUrl !== "string" || !databaseUrl) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (typeof caFile !== "string" || !caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  const validHost = parsed.hostname === `db.${ref}.supabase.co`
    || parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`;
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.pathname !== "/postgres"
    || !validHost || parsed.hostname.endsWith(".pooler.supabase.com") && parsed.port !== "5432") {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, databaseUrl, caFile };
}

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;"
    || meaningful.at(-1)?.line.toLowerCase() !== "commit;") throw new Error("MIGRATION_BOUNDARY_INVALID");
  if (lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_NESTED_BOUNDARY");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

async function main() {
  const { ref, databaseUrl, caFile } = validateTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(resolve("supabase/migrations", migrationName), "utf8");
  const body = migrationBody(source);
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-byok-route-review-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const before = await client.query(`select current_database() as database_name,
      current_user as database_role, current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      to_regprocedure($1) is null as function_absent`, [functionSignature]);
    const baseline = before.rows[0];
    if (baseline.database_name !== "postgres" || baseline.database_role !== "postgres"
      || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== expectedLedgerCount
      || baseline.latest_migration !== expectedLedgerVersion || baseline.function_absent !== true) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; set local idle_in_transaction_session_timeout='120s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:byok-route-review-qualification',0))");
    await client.query(body);

    const privileges = await client.query(`select
      to_regprocedure($1) is not null as function_present,
      pg_catalog.pg_get_userbyid(p.proowner) = 'noitra_rpc_owner' as expected_owner,
      has_function_privilege('noitra_registry_operator', $1, 'EXECUTE') as operator_can_execute,
      has_function_privilege('postgres', $1, 'EXECUTE') as admin_can_execute,
      not has_function_privilege('noitra_web', $1, 'EXECUTE') as web_cannot_execute,
      not has_function_privilege('noitra_worker', $1, 'EXECUTE') as worker_cannot_execute,
      not has_function_privilege('authenticated', $1, 'EXECUTE') as authenticated_cannot_execute,
      position('secret_ref' in pg_catalog.pg_get_functiondef(p.oid)) = 0 as function_does_not_read_secret_ref,
      has_column_privilege('noitra_rpc_owner', 'public.credential_handles', 'owner_id', 'SELECT') as owner_column_select,
      has_column_privilege('noitra_rpc_owner', 'public.credential_handles', 'provider_verified_at', 'SELECT') as verified_column_select
      from pg_catalog.pg_proc p where p.oid = to_regprocedure($1)`, [functionSignature]);
    const access = privileges.rows[0];
    if (!access || Object.values(access).some((value) => value !== true)) {
      throw new Error("HOSTED_MIGRATION_PRIVILEGE_POSTCONDITION_FAILED");
    }

    const queueResult = await client.query(
      "select private.list_byok_route_review_queue_v1(null, null, 1) as queue",
    );
    const queue = queueResult.rows[0]?.queue;
    if (!queue || queue.schemaVersion !== 1 || !Array.isArray(queue.requests)
      || queue.requests.length > 1 || typeof queue.hasMore !== "boolean") {
      throw new Error("HOSTED_OPERATOR_QUEUE_CALL_FAILED");
    }
    await client.query("reset role");
    const identity = await client.query(`select current_user as database_role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration`);
    if (identity.rows[0]?.database_role !== "postgres"
      || Number(identity.rows[0]?.migration_count) !== expectedLedgerCount
      || identity.rows[0]?.latest_migration !== expectedLedgerVersion) {
      throw new Error("HOSTED_MIGRATION_TRANSACTION_STATE_CHANGED");
    }

    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      to_regprocedure($1) is null as function_absent`, [functionSignature]);
    if (Number(after.rows[0]?.migration_count) !== expectedLedgerCount
      || after.rows[0]?.latest_migration !== expectedLedgerVersion
      || after.rows[0]?.function_absent !== true) throw new Error("HOSTED_MIGRATION_ROLLBACK_POSTCONDITION_FAILED");

    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: baseline.server_version,
      qualifiedMigration: migrationName, operatorQueueCallable: true, transaction: "rolled_back",
      ledgerCountAfter: after.rows[0].migration_count, latestMigrationAfter: after.rows[0].latest_migration })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

await main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  if (/^[A-Z][A-Z0-9_]{0,100}$/.test(message)) {
    process.stderr.write(`${message}\n`);
  } else {
    const sqlState = typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^\d{5}$/u.test(error.code) ? error.code : null;
    const safeMessage = message.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]")
      .replace(/[^A-Za-z0-9_.: -]/gu, " ").slice(0, 160).trim();
    process.stderr.write(`${sqlState ? `DATABASE_SQL_ERROR:${sqlState}:` : "HOSTED_MIGRATION_QUALIFICATION_FAILED:"}${safeMessage}\n`);
  }
  process.exitCode = 1;
});
