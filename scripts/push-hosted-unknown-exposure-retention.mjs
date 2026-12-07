import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261130000006";
const BASELINE_COUNT = 211;
const TARGET_VERSION = "20261130000007";
const TARGET_COUNT = 212;
const MIGRATION = "20261130000007_execution_retain_unknown_provider_exposure.sql";
const SUPABASE_HOME = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function config() {
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF
    || !connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_INVALID");
  const url = new URL(connectionString);
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}`) {
    throw new Error("HOSTED_DATABASE_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function assertExactCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME },
  });
  if (result.error || result.status !== 0) throw new Error(args.includes("--dry-run")
    ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_MIGRATION_PUSH_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const names = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])].sort();
  if (JSON.stringify(names) !== JSON.stringify([MIGRATION])) throw new Error("UNEXPECTED_PENDING_MIGRATION_SET");
}

function check(row, code) {
  if (!row || Object.values(row).some((value) => value !== true)) throw new Error(code);
}

async function main() {
  const { connectionString, caFile } = config();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");

  const qualification = spawnSync(process.execPath,
    ["--env-file-if-exists=.env", "scripts/qualify-hosted-unknown-exposure-retention.mjs", REF], {
      cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
    });
  if (qualification.error || qualification.status !== 0) throw new Error("ROLLBACK_QUALIFICATION_REQUIRED");

  const beforeClient = new Client({ connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-unknown-exposure-retention-pre-push" });
  try {
    await beforeClient.connect();
    const before = (await beforeClient.query(`select current_user='postgres' as admin_role,
      current_setting('server_version') like '17.%' as postgres_17,
      (select count(*)::integer from supabase_migrations.schema_migrations)=${BASELINE_COUNT} as baseline_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$1 as baseline_version,
      pg_catalog.to_regprocedure('private.retain_unknown_execution_attempt_exposure_v1(uuid,uuid,uuid,bigint,uuid)') is null as rpc_absent`,
    [BASELINE_VERSION])).rows[0];
    check(before, "HOSTED_PRE_PUSH_BASELINE_MISMATCH");
  } finally { await beforeClient.end(); }

  assertExactCli(["db", "push", "--dry-run"], connectionString);
  assertExactCli(["db", "push"], connectionString);

  const afterClient = new Client({ connectionString,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-unknown-exposure-retention-post-push" });
  try {
    await afterClient.connect();
    const after = (await afterClient.query(`select current_user='postgres' as admin_role,
      (select count(*)::integer from supabase_migrations.schema_migrations)=${TARGET_COUNT} as target_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$1 as target_version,
      p.oid is not null as rpc_present,
      pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_correct,
      p.prosecdef as security_definer,
      pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_allowed,
      not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE') as anon_denied,
      not pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_denied
      from pg_catalog.pg_proc p where p.oid=pg_catalog.to_regprocedure(
        'private.retain_unknown_execution_attempt_exposure_v1(uuid,uuid,uuid,bigint,uuid)')`,
    [TARGET_VERSION])).rows[0];
    check(after, "HOSTED_POST_PUSH_VERIFICATION_FAILED");
  } finally { await afterClient.end(); }
  process.stdout.write(JSON.stringify({ projectRef: REF, migration: MIGRATION,
    migrationCount: TARGET_COUNT, strictTls: true, rollbackQualification: "passed",
    exactDryRun: "passed", applied: true, modelExecutionReleaseGateChanged: false }) + "\n");
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Za-z0-9_: .-]{1,220}$/u.test(error.message)
    ? error.message : "HOSTED_MIGRATION_PUSH_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
