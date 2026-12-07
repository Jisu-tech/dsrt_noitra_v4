import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261128000008";
const NAME = `${VERSION}_work_byok_class_subset_publication.sql`;
const BASELINE_COUNT = 188;
const BASELINE_VERSION = "20261128000007";
const FUNCTION = "private.guard_route_binding_data_class_evidence_v1()";
let phase = "connect";

function fail(code) { throw new Error(code); }

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF
    || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432")) ) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(resolve("supabase/migrations", NAME), "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-work-byok-class-subset-rollback-qualification" });
  let transactionOpen = false;
  try {
    await client.connect();
    phase = "baseline";
    const before = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      pg_catalog.pg_get_userbyid(p.proowner) as function_owner,
      position('nodes' in pg_catalog.pg_get_functiondef(p.oid))>0 as baseline_guard,
      position('DATA_CLASS_BASELINE_BINDING_MISMATCH' in pg_catalog.pg_get_functiondef(p.oid))>0 as mismatch_rejection
      from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)`, [FUNCTION]);
    const row = before.rows[0];
    if (!row || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.function_owner !== "noitra_rpc_owner" || !row.baseline_guard || !row.mismatch_rejection) fail("HOSTED_BASELINE_MISMATCH");

    phase = "transactional_qualification";
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "migration_rollback_qualification";
    await client.query(migration);
    phase = "contract_predicate_inspection";
    const after = await client.query(`select
      position('is_canonical_data_class_set_v1(new.binding_body->''nodes''->0->''requiredDataClasses'')' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as node_classes_canonical,
      position('where not (new.binding_body->''nodes''->0->''requiredDataClasses'' ? required.value)' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as receipt_subset_enforced,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as owner_preserved,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.route_bindings'::regclass
        and t.tgname='route_binding_data_class_evidence_guard' and t.tgenabled<>'D') as trigger_enabled`, [FUNCTION]);
    if (Object.values(after.rows[0] ?? {}).some((value) => value !== true)) fail("CLASS_SUBSET_QUALIFICATION_FAILED");
    phase = "rollback";
    await client.query("rollback"); transactionOpen = false;
    phase = "rollback_verification";
    const restored = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      position('is distinct from new.binding_body->''requiredDataClasses''' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as old_definition_restored`, [FUNCTION]);
    const result = restored.rows[0];
    if (Number(result.migration_count) !== BASELINE_COUNT || result.latest_version !== BASELINE_VERSION
      || result.old_definition_restored !== true) fail("ROLLBACK_CHECK_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, serverMajor: 17,
      strictTls: true, subsetContractVerified: true, ownershipAndTriggerPreserved: true,
      migrationCountAfterRollback: BASELINE_COUNT, rollbackVerified: true })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

main().catch((error) => {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)
    ? error.message : "HOSTED_QUALIFICATION_FAILED";
  process.stderr.write(`${code} phase=${phase}\n`);
  process.exitCode = 1;
});
