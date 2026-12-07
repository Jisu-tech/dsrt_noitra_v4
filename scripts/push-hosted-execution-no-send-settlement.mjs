import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261130000001";
const BASELINE_COUNT = 206;
const TARGET_VERSION = "20261130000003";
const TARGET_COUNT = 208;
const EXPECTED = [
  "20261130000002_budget_accounts_record_actual_overage.sql",
  "20261130000003_execution_known_not_sent_allocation_return.sql",
];
const SUPABASE_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
function fail(code) { throw new Error(code); }

function config() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) {
    fail("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DB_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function verifyCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])].sort();
  if (JSON.stringify(found) !== JSON.stringify([...EXPECTED].sort())) fail("UNEXPECTED_PENDING_MIGRATION_SET");
}

function check(row, code) { if (!row || Object.values(row).some((value) => value !== true)) fail(code); }

async function main() {
  const { connectionString, caFile } = config();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");

  const qualification = spawnSync(process.execPath,
    ["--env-file-if-exists=.env", "scripts/qualify-hosted-execution-no-send-settlement.mjs", REF], {
      cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
    });
  if (qualification.error || qualification.status !== 0) fail("ROLLBACK_QUALIFICATION_REQUIRED");

  const beforeClient = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-known-not-sent-settlement-pre-push" });
  try {
    await beforeClient.connect();
    const before = (await beforeClient.query(`select current_user='postgres' as admin_role,
      current_setting('server_version') like '17.%' as postgres_17,
      (select count(*)::integer from supabase_migrations.schema_migrations)=${BASELINE_COUNT} as baseline_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$1 as baseline_version,
      exists (select 1 from pg_catalog.pg_constraint c where c.conrelid='public.budget_accounts'::regclass
        and c.conname='budget_accounts_check1') as expected_overage_constraint,
      pg_catalog.to_regprocedure('private.settle_known_not_sent_execution_attempt_v1(uuid,uuid,uuid,bigint,uuid)') is null as rpc_absent`,
      [BASELINE_VERSION])).rows[0];
    check(before, "HOSTED_PRE_PUSH_BASELINE_MISMATCH");
  } finally { await beforeClient.end(); }

  verifyCli(["db", "push", "--dry-run"], connectionString);
  verifyCli(["db", "push"], connectionString);

  const afterClient = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-known-not-sent-settlement-post-push" });
  try {
    await afterClient.connect();
    const after = (await afterClient.query(`select current_user='postgres' as admin_role,
      (select count(*)::integer from supabase_migrations.schema_migrations)=${TARGET_COUNT} as target_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$1 as target_version,
      not exists (select 1 from pg_catalog.pg_constraint c where c.conrelid='public.budget_accounts'::regclass
        and c.conname='budget_accounts_check1') as overage_representable,
      p.oid is not null as settlement_rpc_present,
      pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as rpc_owner_correct,
      pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_can_execute,
      not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE') as anon_denied,
      not pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_denied
      from pg_catalog.pg_proc p where p.oid=pg_catalog.to_regprocedure(
        'private.settle_known_not_sent_execution_attempt_v1(uuid,uuid,uuid,bigint,uuid)')`, [TARGET_VERSION])).rows[0];
    check(after, "HOSTED_POST_PUSH_VERIFICATION_FAILED");
  } finally { await afterClient.end(); }
  process.stdout.write(JSON.stringify({ projectRef: REF, migrations: EXPECTED, migrationCount: TARGET_COUNT,
    strictTls: true, rollbackQualification: "passed", exactDryRun: "passed", applied: true,
    modelExecutionReleaseGateChanged: false }) + "\n");
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}$/u.test(error.message)
    ? error.message : "HOSTED_SETTLEMENT_MIGRATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
