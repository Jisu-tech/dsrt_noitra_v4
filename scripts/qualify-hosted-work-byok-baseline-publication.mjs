import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261128000007";
const NAME = `${VERSION}_work_byok_baseline_binding_publication.sql`;
const BASELINE_COUNT = 187;
const BASELINE_VERSION = "20261128000006";
const MIGRATION = resolve("supabase/migrations", NAME);
const FUNCTIONS = [
  "private.validate_route_binding_publication()",
  "private.guard_route_binding_data_class_evidence_v1()",
];
let phase = "connect";

function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF
    || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (!caFile) fail("DATABASE_CA_FILE_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-work-byok-publication-rollback-qualification" });
  let transactionOpen = false;
  try {
    await client.connect();
    phase = "baseline";
    const before = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      array_to_json(array(select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p
        where p.oid=any(array[to_regprocedure($1),to_regprocedure($2)]) order by p.oid)) as owners`, FUNCTIONS);
    const base = before.rows[0];
    if (base.role !== "postgres" || Number(String(base.server_version).split(".", 1)[0]) !== 17
      || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION
      || !Array.isArray(base.owners) || base.owners.length !== 2 || base.owners.some((owner) => owner !== "noitra_rpc_owner")) {
      process.stderr.write(`${JSON.stringify({ baselineMismatch: true, postgresRole: base.role === "postgres",
        postgres17: Number(String(base.server_version).split(".", 1)[0]) === 17,
        migrationCount: Number(base.migration_count), latestExpected: base.latest_version === BASELINE_VERSION,
        owners: Array.isArray(base.owners) ? base.owners : null })}\n`);
      fail("HOSTED_BASELINE_MISMATCH");
    }

    phase = "transactional_qualification";
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "apply_migration_in_transaction";
    await client.query(migration);

    phase = "guard_and_acl_checks";
    const after = await client.query(`select
      pg_catalog.pg_get_functiondef(to_regprocedure($1)) as publication_definition,
      pg_catalog.pg_get_functiondef(to_regprocedure($2)) as classification_definition,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as publication_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as classification_owner,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_execute,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.route_bindings'::regclass
        and t.tgname='route_binding_publication_guard' and t.tgenabled <> 'D') as publication_trigger_enabled,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.route_bindings'::regclass
        and t.tgname='route_binding_data_class_evidence_guard' and t.tgenabled <> 'D') as classification_trigger_enabled`, FUNCTIONS);
    const row = after.rows[0];
    if (!row.publication_definition.includes("ROUTE_BINDING_BASELINE_PINS_MISMATCH")
      || !row.publication_definition.includes("ROUTE_BINDING_NODE_SELECTION_MISMATCH")
      || !row.classification_definition.includes("DATA_CLASS_BASELINE_BINDING_MISMATCH")
      || !row.classification_definition.includes("DATA_CLASS_ROUTE_NODE_MISMATCH")
      || row.publication_owner !== "noitra_rpc_owner" || row.classification_owner !== "noitra_rpc_owner"
      || row.worker_execute !== false || row.publication_trigger_enabled !== true
      || row.classification_trigger_enabled !== true) fail("BASELINE_PUBLICATION_GUARD_QUALIFICATION_FAILED");

    phase = "rollback";
    await client.query("rollback"); transactionOpen = false;
    phase = "rollback_verification";
    const restored = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      position('ROUTE_BINDING_BASELINE_PINS_MISMATCH' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))=0 as publication_restored,
      position('DATA_CLASS_BASELINE_BINDING_MISMATCH' in pg_catalog.pg_get_functiondef(to_regprocedure($2)))=0 as classification_restored`, FUNCTIONS);
    const rollback = restored.rows[0];
    if (Number(rollback.migration_count) !== BASELINE_COUNT || rollback.latest_version !== BASELINE_VERSION
      || rollback.publication_restored !== true || rollback.classification_restored !== true) fail("ROLLBACK_CHECK_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, serverMajor: 17,
      strictTls: true, functionOwnershipPreserved: true, searchGuardsPreserved: true, triggersEnabled: true,
      migrationCountAfterRollback: BASELINE_COUNT, rollbackVerified: true })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

main().catch((error) => {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)
      ? error.message : "HOSTED_QUALIFICATION_FAILED";
  const pgCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : "none";
  const errorName = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,40}$/u.test(error.name) ? error.name : "Error";
  const networkCodes = typeof error === "object" && error !== null && "errors" in error && Array.isArray(error.errors)
    ? error.errors.map((item) => item && typeof item.code === "string" && /^[A-Z0-9_]{1,32}$/u.test(item.code) ? item.code : "unknown")
    : [];
  process.stderr.write(`${code} phase=${phase} pg=${pgCode} type=${errorName} causes=${networkCodes.join(",") || "none"}\n`);
  process.exitCode = 1;
});
