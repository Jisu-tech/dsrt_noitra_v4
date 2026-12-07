import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261130000008";
const BASELINE_COUNT = 213;
const TARGET_VERSION = "20261130000009";
const TARGET_COUNT = 214;
const MIGRATION = "20261130000009_expired_unconsumed_attempt_allocation_return.sql";
const HELPER = "private.release_unconsumed_expired_execution_allocations_v1(uuid,uuid,uuid,uuid,uuid,bigint,text,uuid,bigint,timestamp with time zone)";
const TRIGGER_FN = "private.release_unconsumed_expired_attempts_on_job_recovery_v1()";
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

function exactCli(args, connectionString) {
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
    ["--env-file-if-exists=.env", "scripts/qualify-hosted-expired-unconsumed-allocation-return.mjs", REF], {
      cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1" },
    });
  if (qualification.error || qualification.status !== 0) {
    const output = `${qualification.stderr ?? ""}\n${qualification.stdout ?? ""}`;
    const detail = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
    const safeDetail = /^[A-Za-z0-9_: .-]{1,220}$/u.test(detail) ? detail : "QUALIFIER_EXITED_WITHOUT_SAFE_DETAIL";
    throw new Error(`ROLLBACK_QUALIFICATION_REQUIRED:${safeDetail}`);
  }

  const beforeClient = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-unconsumed-return-pre-push" });
  try {
    await beforeClient.connect();
    check((await beforeClient.query(`select current_user='postgres' as admin_role,
      current_setting('server_version') like '17.%' as postgres_17,
      (select count(*)::integer from supabase_migrations.schema_migrations)=${BASELINE_COUNT} as baseline_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$1 as baseline_version,
      not exists (select 1 from pg_catalog.pg_trigger where tgrelid='private.execution_node_jobs'::regclass
        and tgname='execution_node_attempt_pre_send_recovery') as trigger_absent`, [BASELINE_VERSION])).rows[0],
    "HOSTED_PRE_PUSH_BASELINE_MISMATCH");
  } finally { await beforeClient.end(); }

  exactCli(["db", "push", "--dry-run"], connectionString);
  exactCli(["db", "push"], connectionString);

  const afterClient = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-unconsumed-return-post-push" });
  try {
    await afterClient.connect();
    const after = (await afterClient.query(`select current_user='postgres' as admin_role,
      (select count(*)::integer from supabase_migrations.schema_migrations)=${TARGET_COUNT} as target_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$1 as target_version,
      p.oid is not null as recovery_function_present,
      pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as recovery_owner_correct,
      p.prosecdef as recovery_security_definer,
      not pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_direct_execution_denied,
      not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not pg_catalog.has_function_privilege('postgres',$2,'EXECUTE') as migration_role_function_execute_revoked,
      t.tgname is not null as recovery_trigger_present,
      exists (select 1 from pg_catalog.pg_trigger et where et.tgrelid='private.execution_node_jobs'::regclass
        and et.tgname='execution_node_attempt_exposure_recovery') as consumed_send_trigger_preserved
      from pg_catalog.pg_proc p cross join pg_catalog.pg_trigger t
      where p.oid=pg_catalog.to_regprocedure($3)
        and t.tgrelid='private.execution_node_jobs'::regclass and t.tgname='execution_node_attempt_pre_send_recovery'`,
    [TARGET_VERSION,TRIGGER_FN,HELPER])).rows[0];
    check(after, "HOSTED_POST_PUSH_VERIFICATION_FAILED");
  } finally { await afterClient.end(); }
  process.stdout.write(JSON.stringify({ projectRef: REF, migration: MIGRATION,
    migrationCount: TARGET_COUNT, strictTls: true, rollbackQualification: "passed",
    exactDryRun: "passed", applied: true, runtimeAllocationScenariosQualified: false }) + "\n");
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Za-z0-9_: .-]{1,220}$/u.test(error.message)
    ? error.message : "HOSTED_MIGRATION_PUSH_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
