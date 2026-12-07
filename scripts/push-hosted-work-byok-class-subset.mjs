import { readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261128000008";
const NAME = `${VERSION}_work_byok_class_subset_publication.sql`;
const COUNT = 189;
const PRIOR_VERSION = "20261128000007";
const CA_CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const FUNCTION = "private.guard_route_binding_data_class_evidence_v1()";

function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) fail("DATABASE_URL_TARGET_INVALID");
  return { connectionString, caFile };
}

function runCli(args, connectionString) {
  const cliPath = resolve("node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath, [cliPath, ...args, "--workdir", process.cwd(),
    "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CA_CACHE },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const migrations = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== NAME) fail("UNEXPECTED_MIGRATION_SET");
}

async function inspect(connectionString, ca, applied) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-work-byok-class-subset-push-guard" });
  try {
    await client.connect();
    const row = (await client.query(`select current_user as database_role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      position('requiredDataClasses'' ? required.value' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as marker_present,
      position('DATA_CLASS_BASELINE_BINDING_MISMATCH' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as baseline_guard_present,
      position('DATA_CLASS_ROUTE_NODE_MISMATCH' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as search_guard_present,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as owner_preserved,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.route_bindings'::regclass
        and t.tgname='route_binding_data_class_evidence_guard' and t.tgenabled<>'D') as trigger_enabled`, [FUNCTION])).rows[0];
    const expectedCount = applied ? COUNT : COUNT - 1;
    const expectedVersion = applied ? VERSION : PRIOR_VERSION;
    if (row.database_role !== "postgres" || Number(row.migration_count) !== expectedCount || row.latest_version !== expectedVersion
      || row.marker_present !== applied || row.baseline_guard_present !== true || row.search_guard_present !== true
      || row.owner_preserved !== true || row.trigger_enabled !== true) fail(applied ? "HOSTED_POSTCHECK_FAILED" : "HOSTED_BASELINE_MISMATCH");
    return { migrationCount: Number(row.migration_count), latestVersion: row.latest_version };
  } finally { await client.end(); }
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CA_CACHE, { recursive: true });
  const before = await inspect(connectionString, ca, false);
  runCli(["db", "push", "--dry-run"], connectionString);
  const dryRun = await inspect(connectionString, ca, false);
  if (dryRun.latestVersion !== before.latestVersion || dryRun.migrationCount !== before.migrationCount) fail("HOSTED_BASELINE_CHANGED_BEFORE_PUSH");
  runCli(["db", "push"], connectionString);
  const after = await inspect(connectionString, ca, true);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, ...after, migration: NAME,
    dryRunSet: [NAME], applied: true, strictTls: true, subsetContract: "passed" })}\n`);
}

main().catch((error) => {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message) ? error.message : "HOSTED_MIGRATION_PUSH_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
