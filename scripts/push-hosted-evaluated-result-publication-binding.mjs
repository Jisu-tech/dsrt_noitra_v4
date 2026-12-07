import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 251;
const BASELINE_VERSION = "20261205000004";
const MIGRATION = "20261205000005_evaluated_result_publication_attempt_binding.sql";
const FN = "private.enqueue_evaluated_result_publication_v1()";
let phase = "configuration";

function fail(code) { throw new Error(code); }

function adminUrl() {
  const value = process.env.SUPABASE_DB_ADMIN_URL;
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF
    || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF || !value) {
    fail("PROJECT_CONFIRMATION_OR_ADMIN_URL_MISMATCH");
  }
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}`) fail("ADMIN_DATABASE_TARGET_INVALID");
  return value;
}

function runCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1",
      SUPABASE_HOME: "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase" },
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (result.error || result.status !== 0) {
    const parsedPassword = new URL(connectionString).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(connectionString, "[redacted]");
    if (parsedPassword) safe = safe.replaceAll(parsedPassword, "[redacted]").replaceAll(decodeURIComponent(parsedPassword), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  if (found.length !== 1 || found[0] !== MIGRATION) fail("UNEXPECTED_PENDING_MIGRATION_SET");
}

async function main() {
  const connectionString = adminUrl();
  const caPath = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caPath) fail("DATABASE_CA_FILE_REQUIRED");
  const ca = await readFile(caPath, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const migration = (await readFile(resolve("supabase/migrations", MIGRATION), "utf8"))
    .replace(/^\uFEFF/u, "").trim().replace(/^(?:--[^\r\n]*\r?\n)+/u, "");
  if (!/^begin;[\s\S]*commit;$/iu.test(migration)) fail("MIGRATION_TRANSACTION_INVALID");
  const migrationBody = migration.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-publication-binding-migration" });
  let connected = false;
  try {
    phase = "baseline_check";
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as trigger_function_present,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as trigger_owner,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='private.evaluation_verifier_jobs'::regclass
        and t.tgname='evaluation_verifier_completion_publication_outbox' and not t.tgisinternal and t.tgenabled='O') as trigger_enabled,
      to_regclass('private.evaluated_result_publication_jobs') is not null as queue_present,
      (select count(*)::integer from private.evaluation_verifier_jobs where state='completed') as completed_verifier_jobs,
      exists(select 1 from supabase_migrations.schema_migrations where version='20261205000005') as migration_already_recorded`, [FN]);
    const row = baseline.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.trigger_function_present !== true || row.trigger_owner !== true || row.trigger_enabled !== true
      || row.queue_present !== true || row.migration_already_recorded !== false) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    if (Number(row.completed_verifier_jobs) !== 0) fail("COMPLETED_VERIFIER_BACKFILL_REQUIRES_REVIEW");

    phase = "rollback_qualification";
    await client.query("begin");
    try {
      await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'");
      await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:publication-attempt-binding',0))");
      await client.query(migrationBody);
      const qualified = await client.query(`select
        (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as owner_ok,
        position('v_evaluation.attempt_id' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))=0 as invalid_field_removed,
        position('new.candidate_manifest_digest' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as candidate_binding_present,
        not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
        not has_function_privilege('authenticated',$1,'EXECUTE') as browser_denied,
        (select count(*)::integer=0 from private.evaluated_result_publication_jobs) as no_existing_outbox_rows`, [FN]);
      if (Object.values(qualified.rows[0] ?? {}).some((value) => value !== true)) fail("HOSTED_ROLLBACK_QUALIFICATION_FAILED");
    } finally { phase = "rollback"; await client.query("rollback"); }
  } finally { if (connected) await client.end(); }

  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], connectionString);
  phase = "migration_apply";
  runCli(["db", "push"], connectionString);

  const post = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-publication-binding-migration-postcheck" });
  connected = false;
  try {
    phase = "post_push_check";
    await post.connect(); connected = true;
    const result = await post.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as owner_ok,
      position('v_evaluation.attempt_id' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))=0 as invalid_field_removed,
      position('new.candidate_manifest_digest' in pg_catalog.pg_get_functiondef(to_regprocedure($1)))>0 as candidate_binding_present,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='private.evaluation_verifier_jobs'::regclass
        and t.tgname='evaluation_verifier_completion_publication_outbox' and not t.tgisinternal and t.tgenabled='O') as trigger_enabled,
      (select count(*)::integer=1 from supabase_migrations.schema_migrations where version=$2) as migration_recorded,
      (select count(*)::integer=0 from private.evaluated_result_publication_jobs) as no_outbox_rows`, [FN, MIGRATION.slice(0, 14)]);
    const row = result.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== MIGRATION.slice(0, 14)
      || Object.values(row).some((value, index) => index >= 4 && value !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
  } finally { if (connected) await post.end(); }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION.slice(0, 14), strictTls: true,
    hostedRollbackQualification: "passed_and_rolled_back", migrationPush: "applied", hostedPostchecks: "passed",
    completedVerifierBackfill: "none", modelExecution: "unchanged" })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}(?::[0-9]+)?$/u.test(error.message)
    ? error.message : "HOSTED_PUBLICATION_BINDING_MIGRATION_FAILED";
  process.stderr.write(`${JSON.stringify({ phase, error: message })}\n`);
  process.exitCode = 1;
});
