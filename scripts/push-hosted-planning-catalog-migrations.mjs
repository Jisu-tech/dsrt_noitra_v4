import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 225;
const BASELINE_VERSION = "20261130000020";
const VERSIONS = ["20261130000021", "20261130000022"];
const NAMES = [
  "20261130000021_planning_catalog_status_audit.sql",
  "20261130000022_planning_step_output_schema_contract.sql",
];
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

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line === "begin;") lines.splice(meaningful[0].index, 1);
  const last = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--")).at(-1);
  if (last?.line === "commit;") lines.splice(last.index, 1);
  return lines.join("\n");
}

function runCli(args, adminUrl) {
  const cli = process.env.NOITRA_SUPABASE_CLI ?? (process.platform === "win32" ? "supabase.exe" : "supabase");
  const result = spawnSync(cli, [...args,
    "--workdir", process.cwd(), "--db-url", adminUrl, "--skip-vault", "--yes"], {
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
  if (files.length !== NAMES.length || NAMES.some((name) => !files.includes(name))) fail("UNEXPECTED_MIGRATION_SET");
}

async function readState(client) {
  const result = await client.query(`select current_database() as database_name,current_user as database_role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    exists(select 1 from information_schema.columns where table_schema='private' and table_name='planning_catalog_live_status'
      and column_name='last_transition_reason_code') as catalog_reason_column,
    exists(select 1 from information_schema.columns where table_schema='private' and table_name='planning_recipe_live_status'
      and column_name='last_transition_reason_code') as recipe_reason_column,
    exists(select 1 from information_schema.columns where table_schema='private' and table_name='planning_template_live_status'
      and column_name='last_transition_reason_code') as template_reason_column,
    to_regclass('private.planning_catalog_control_events') is not null as audit_table,
    to_regprocedure('private.record_planning_catalog_control_event()') is not null as audit_function,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass('private.planning_catalog_live_status')
      and tgname='planning_catalog_control_audit' and not tgisinternal) as audit_trigger,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass('private.planning_recipe_live_status')
      and tgname='planning_recipe_control_audit' and not tgisinternal) as recipe_audit_trigger,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass('private.planning_template_live_status')
      and tgname='planning_template_control_audit' and not tgisinternal) as template_audit_trigger,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass('private.planning_catalog_control_events')
      and tgname='planning_catalog_control_events_append_only' and not tgisinternal) as audit_append_only,
    coalesce((select relrowsecurity from pg_catalog.pg_class where oid=to_regclass('private.planning_catalog_control_events')),false) as audit_rls,
    coalesce((select pg_catalog.pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_catalog.pg_proc
      where oid=to_regprocedure('private.record_planning_catalog_control_event()')),false) as audit_function_owner,
    case when to_regclass('private.planning_catalog_control_events') is null then true
      else not has_table_privilege('noitra_web',to_regclass('private.planning_catalog_control_events'),'SELECT') end as web_audit_read_denied,
    case when to_regclass('private.planning_catalog_control_events') is null then true
      else not has_table_privilege('noitra_worker',to_regclass('private.planning_catalog_control_events'),'SELECT') end as worker_audit_read_denied,
    exists(select 1 from information_schema.columns where table_schema='private' and table_name='planning_recipe_step_revisions'
      and column_name='schema_revision_id' and is_nullable='YES') as step_schema_nullable`);
  return result.rows[0];
}

function assertAppliedState(state, count, latest) {
  if (state?.database_name !== "postgres" || state.database_role !== "postgres"
    || Number(String(state.server_version).split(".", 1)[0]) !== 17
    || Number(state.migration_count) !== count || state.latest_version !== latest
    || state.catalog_reason_column !== true || state.audit_table !== true || state.audit_function !== true
    || state.recipe_reason_column !== true || state.template_reason_column !== true
    || state.audit_trigger !== true || state.recipe_audit_trigger !== true || state.template_audit_trigger !== true
    || state.audit_append_only !== true || state.audit_rls !== true || state.audit_function_owner !== true
    || state.web_audit_read_denied !== true || state.worker_audit_read_denied !== true
    || state.step_schema_nullable !== true) fail("PLANNING_MIGRATION_POSTCONDITION_FAILED");
}

async function qualifyAndRollback(adminUrl, ca, migrationSources) {
  const client = await connect(adminUrl, ca, "noitra-planning-catalog-migrations-rollback-qualification");
  let transactionOpen = false;
  try {
    const before = await readState(client);
    if (before.database_name !== "postgres" || before.database_role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.catalog_reason_column || before.recipe_reason_column || before.template_reason_column
      || before.audit_table || before.audit_function || before.audit_trigger
      || before.recipe_audit_trigger || before.template_audit_trigger || before.audit_append_only
      || before.step_schema_nullable) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='45s'; set local idle_in_transaction_session_timeout='60s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:planning-catalog-migrations:21-22',0))");
    for (const [index, migration] of migrationSources.entries()) {
      phase = `rollback_qualification_${VERSIONS[index]}`;
      await client.query(migrationBody(migration));
    }
    assertAppliedState(await readState(client), BASELINE_COUNT, BASELINE_VERSION);
    phase = "rollback_qualification_postcondition";
    await client.query("rollback"); transactionOpen = false;
    const after = await readState(client);
    if (after.database_name !== "postgres" || after.database_role !== "postgres"
      || Number(after.migration_count) !== BASELINE_COUNT || after.latest_version !== BASELINE_VERSION
      || after.catalog_reason_column || after.recipe_reason_column || after.template_reason_column
      || after.audit_table || after.audit_function || after.audit_trigger
      || after.recipe_audit_trigger || after.template_audit_trigger || after.audit_append_only
      || after.step_schema_nullable) fail("PLANNING_MIGRATION_ROLLBACK_POSTCONDITION_FAILED");
    return { rollbackQualification: true, qualifiedMigrations: NAMES.length, persistentMutation: false };
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const adminUrl = validateDatabaseUrl(process.env.SUPABASE_DB_ADMIN_URL);
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("DATABASE_CA_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const migrationSources = await Promise.all(NAMES.map((name) => readFile(resolve("supabase/migrations", name), "utf8")));
  const initial = await connect(adminUrl, ca, "noitra-planning-catalog-migrations-baseline");
  let baseline;
  try { baseline = await readState(initial); } finally { await initial.end(); }

  if (Number(baseline.migration_count) === BASELINE_COUNT + NAMES.length && baseline.latest_version === VERSIONS.at(-1)) {
    assertAppliedState(baseline, BASELINE_COUNT + NAMES.length, VERSIONS.at(-1));
    process.stdout.write(`${JSON.stringify({ projectRef: REF, alreadyApplied: true,
      migrationCount: baseline.migration_count, latestMigration: baseline.latest_version,
      statusAudit: true, stepSchemaNullable: true })}\n`);
    return;
  }
  if (Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest_version !== BASELINE_VERSION) {
    fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  }

  phase = "rollback_qualification";
  const qualification = await qualifyAndRollback(adminUrl, ca, migrationSources);
  await mkdir(CACHE, { recursive: true });
  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply";
  runCli(["db", "push"], adminUrl);
  phase = "post_push_verification";
  const verify = await connect(adminUrl, ca, "noitra-planning-catalog-migrations-post-push");
  let state;
  try { state = await readState(verify); } finally { await verify.end(); }
  assertAppliedState(state, BASELINE_COUNT + NAMES.length, VERSIONS.at(-1));
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migrations: NAMES,
    exactSetApplied: true, ...qualification, migrationCount: state.migration_count,
    latestMigration: state.latest_version, statusAudit: true, stepSchemaNullable: true })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : "PLANNING_MIGRATION_PUSH_FAILED";
  process.stderr.write(`${phase}:${message}\n`);
  process.exitCode = 1;
});
