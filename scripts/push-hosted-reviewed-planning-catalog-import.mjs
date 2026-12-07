import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 227;
const BASELINE_VERSION = "20261130000022";
const VERSION = "20261130000023";
const MIGRATION = `${VERSION}_reviewed_planning_catalog_import.sql`;
const FUNCTION = "private.import_reviewed_planning_catalog_v1(uuid,uuid,jsonb,text,text)";
const TABLE = "private.planning_catalog_import_reviews";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function validateDatabaseUrl(value) {
  if (!value) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || pooler)
    || username !== (pooler ? `postgres.${REF}` : "postgres") || pooler && url.port !== "5432") {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return value;
}

async function connect(connectionString, ca, applicationName) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
  await client.connect();
  return client;
}

function cli(args, adminUrl) {
  const command = process.env.NOITRA_SUPABASE_CLI ?? (process.platform === "win32" ? "supabase.exe" : "supabase");
  const result = spawnSync(command, [...args, "--workdir", process.cwd(), "--db-url", adminUrl, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) {
    const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const password = new URL(adminUrl).password;
    let safe = raw.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(adminUrl, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const files = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (files.length !== 1 || files[0] !== MIGRATION) fail("UNEXPECTED_MIGRATION_SET");
}

async function state(client) {
  const result = await client.query(`select current_database() as database_name,current_user as database_role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    to_regprocedure($1) is not null as function_present,to_regclass($2) is not null as table_present,
    coalesce((select c.relrowsecurity and c.relforcerowsecurity from pg_catalog.pg_class c
      where c.oid=to_regclass($2)),false) as forced_rls,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass($2)
      and tgname='planning_catalog_import_reviews_append_only' and not tgisinternal) as append_only,
    coalesce((select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p
      where p.oid=to_regprocedure($1)),false) as function_owner,
    case when to_regprocedure($1) is null then false else has_function_privilege('noitra_registry_operator_login',to_regprocedure($1),'EXECUTE') end as operator_execute,
    case when to_regprocedure($1) is null then true else not has_function_privilege('noitra_web',to_regprocedure($1),'EXECUTE') end as web_execute_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('noitra_worker',to_regprocedure($1),'EXECUTE') end as worker_execute_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('authenticated',to_regprocedure($1),'EXECUTE') end as authenticated_execute_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('anon',to_regprocedure($1),'EXECUTE') end as anon_execute_denied,
    case when to_regclass($2) is null then true else not has_table_privilege('noitra_registry_operator_login',to_regclass($2),'SELECT') end as operator_direct_read_denied,
    case when to_regclass($2) is null then true else not has_table_privilege('noitra_web',to_regclass($2),'SELECT') end as web_direct_read_denied,
    case when to_regclass($2) is null then true else not has_table_privilege('noitra_worker',to_regclass($2),'SELECT') end as worker_direct_read_denied`, [FUNCTION, TABLE]);
  return result.rows[0];
}

function assertPostState(row, count, version) {
  if (row?.database_name !== "postgres" || row.database_role !== "postgres"
    || Number(String(row.server_version).split(".", 1)[0]) !== 17
    || Number(row.migration_count) !== count || row.latest_version !== version
    || row.function_present !== true || row.table_present !== true || row.forced_rls !== true
    || row.append_only !== true || row.function_owner !== true || row.operator_execute !== true
    || row.web_execute_denied !== true || row.worker_execute_denied !== true
    || row.authenticated_execute_denied !== true || row.anon_execute_denied !== true
    || row.operator_direct_read_denied !== true || row.web_direct_read_denied !== true
    || row.worker_direct_read_denied !== true) fail("PLANNING_CATALOG_IMPORT_SECURITY_POSTCONDITION_FAILED");
}

async function qualify(adminUrl, ca, migration) {
  const client = await connect(adminUrl, ca, "noitra-reviewed-planning-catalog-import-qualification");
  let open = false;
  try {
    const before = await state(client);
    if (before.database_name !== "postgres" || before.database_role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.function_present || before.table_present) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    await client.query("begin"); open = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='75s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:reviewed-planning-catalog-import:23',0))");
    const body = migration.replace(/^\s*(?:--[^\r\n]*\r?\n\s*)*begin\s*;\s*/iu, "")
      .replace(/\s*commit\s*;\s*$/iu, "");
    phase = "rollback_migration_qualification";
    await client.query(body);
    const qualified = await state(client);
    assertPostState(qualified, BASELINE_COUNT, BASELINE_VERSION);

    await client.query("rollback"); open = false;
    const after = await state(client);
    if (Number(after.migration_count) !== BASELINE_COUNT || after.latest_version !== BASELINE_VERSION
      || after.function_present || after.table_present) fail("ROLLBACK_POSTCONDITION_FAILED");
    return { rollbackQualification: true, authorizationAndAppendOnlyVerified: true };
  } finally {
    if (open) await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const adminUrl = validateDatabaseUrl(process.env.SUPABASE_DB_ADMIN_URL);
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("DATABASE_CA_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const migration = await readFile(resolve("supabase/migrations", MIGRATION), "utf8");
  const initialClient = await connect(adminUrl, ca, "noitra-reviewed-planning-catalog-import-baseline");
  let initial;
  try { initial = await state(initialClient); } finally { await initialClient.end(); }
  if (Number(initial.migration_count) === BASELINE_COUNT + 1 && initial.latest_version === VERSION) {
    assertPostState(initial, BASELINE_COUNT + 1, VERSION);
    process.stdout.write(`${JSON.stringify({ projectRef: REF, alreadyApplied: true, migrationCount: initial.migration_count,
      latestMigration: initial.latest_version, leastPrivilegeImport: true })}\n`);
    return;
  }
  if (Number(initial.migration_count) !== BASELINE_COUNT || initial.latest_version !== BASELINE_VERSION) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  phase = "rollback_qualification";
  const qualification = await qualify(adminUrl, ca, migration);
  await mkdir(CACHE, { recursive: true });
  phase = "migration_dry_run";
  cli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply";
  cli(["db", "push"], adminUrl);
  phase = "post_push_verification";
  const client = await connect(adminUrl, ca, "noitra-reviewed-planning-catalog-import-post-push");
  let after;
  try { after = await state(client); } finally { await client.end(); }
  assertPostState(after, BASELINE_COUNT + 1, VERSION);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, exactSetApplied: true,
    ...qualification, migrationCount: after.migration_count, latestMigration: after.latest_version,
    leastPrivilegeImport: true })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : "PLANNING_CATALOG_IMPORT_MIGRATION_FAILED";
  process.stderr.write(`${phase}:${message}\n`);
  process.exitCode = 1;
});
