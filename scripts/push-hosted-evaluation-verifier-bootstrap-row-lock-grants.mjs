import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 252;
const BASELINE_VERSION = "20261205000005";
const MIGRATION = "20261205000006_evaluation_verifier_bootstrap_row_lock_privileges.sql";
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
    const password = new URL(connectionString).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(connectionString, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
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
    connectionTimeoutMillis: 10_000, application_name: "noitra-verifier-lock-grants-migration" });
  let connected = false;
  try {
    phase = "baseline_check";
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      has_column_privilege('noitra_rpc_owner','public.route_bindings','route_binding_id','update') as binding_lock_grant,
      has_column_privilege('noitra_rpc_owner','public.route_decisions','route_decision_id','update') as decision_lock_grant,
      has_column_privilege('noitra_rpc_owner','private.plan_candidates','candidate_id','update') as candidate_lock_grant,
      has_column_privilege('noitra_rpc_owner','private.plan_decisions','decision_id','update') as plan_lock_grant,
      has_table_privilege('noitra_rpc_owner','public.route_bindings','update') as broad_binding_update,
      has_table_privilege('noitra_rpc_owner','public.route_decisions','update') as broad_decision_update,
      has_table_privilege('noitra_rpc_owner','private.plan_candidates','update') as broad_candidate_update,
      has_table_privilege('noitra_rpc_owner','private.plan_decisions','update') as broad_plan_update,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as migration_recorded`, [MIGRATION.slice(0,14)]);
    const row = baseline.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".",1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.binding_lock_grant || row.decision_lock_grant || row.candidate_lock_grant || row.plan_lock_grant
      || row.broad_binding_update || row.broad_decision_update || row.broad_candidate_update || row.broad_plan_update
      || row.migration_recorded) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

    phase = "rollback_qualification";
    await client.query("begin");
    try {
      await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'");
      await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:verifier-bootstrap-lock-grants',0))");
      await client.query(migrationBody);
      await client.query("set local role noitra_rpc_owner");
      for (const statement of [
        "select route_binding_id from public.route_bindings where false for share",
        "select route_decision_id from public.route_decisions where false for share",
        "select candidate_id from private.plan_candidates where false for share",
        "select decision_id from private.plan_decisions where false for share",
      ]) await client.query(statement);
      const qualified = await client.query(`select
        has_column_privilege('noitra_rpc_owner','public.route_bindings','route_binding_id','update') as binding_lock_grant,
        has_column_privilege('noitra_rpc_owner','public.route_decisions','route_decision_id','update') as decision_lock_grant,
        has_column_privilege('noitra_rpc_owner','private.plan_candidates','candidate_id','update') as candidate_lock_grant,
        has_column_privilege('noitra_rpc_owner','private.plan_decisions','decision_id','update') as plan_lock_grant,
        has_table_privilege('noitra_rpc_owner','public.route_bindings','update') as broad_binding_update,
        has_table_privilege('noitra_rpc_owner','public.route_decisions','update') as broad_decision_update,
        has_table_privilege('noitra_rpc_owner','private.plan_candidates','update') as broad_candidate_update,
        has_table_privilege('noitra_rpc_owner','private.plan_decisions','update') as broad_plan_update`);
      const result = qualified.rows[0];
      if (!result.binding_lock_grant || !result.decision_lock_grant || !result.candidate_lock_grant
        || !result.plan_lock_grant || result.broad_binding_update || result.broad_decision_update
        || result.broad_candidate_update || result.broad_plan_update) fail("HOSTED_ROLLBACK_QUALIFICATION_FAILED");
    } finally { phase = "rollback"; await client.query("rollback"); }
  } finally { if (connected) await client.end(); }

  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], connectionString);
  phase = "migration_apply";
  runCli(["db", "push"], connectionString);

  const post = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-verifier-lock-grants-postcheck" });
  connected = false;
  try {
    phase = "post_push_check";
    await post.connect(); connected = true;
    const result = await post.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      has_column_privilege('noitra_rpc_owner','public.route_bindings','route_binding_id','update') as binding_lock_grant,
      has_column_privilege('noitra_rpc_owner','public.route_decisions','route_decision_id','update') as decision_lock_grant,
      has_column_privilege('noitra_rpc_owner','private.plan_candidates','candidate_id','update') as candidate_lock_grant,
      has_column_privilege('noitra_rpc_owner','private.plan_decisions','decision_id','update') as plan_lock_grant,
      has_table_privilege('noitra_rpc_owner','public.route_bindings','update') as broad_binding_update,
      has_table_privilege('noitra_rpc_owner','public.route_decisions','update') as broad_decision_update,
      has_table_privilege('noitra_rpc_owner','private.plan_candidates','update') as broad_candidate_update,
      has_table_privilege('noitra_rpc_owner','private.plan_decisions','update') as broad_plan_update,
      (select count(*)::integer=1 from supabase_migrations.schema_migrations where version=$1) as migration_recorded`, [MIGRATION.slice(0,14)]);
    const row = result.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".",1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== MIGRATION.slice(0,14)
      || !row.binding_lock_grant || !row.decision_lock_grant || !row.candidate_lock_grant || !row.plan_lock_grant
      || row.broad_binding_update || row.broad_decision_update || row.broad_candidate_update || row.broad_plan_update
      || !row.migration_recorded) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
  } finally { if (connected) await post.end(); }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION.slice(0,14), strictTls: true,
    hostedRollbackQualification: "passed_and_rolled_back", migrationPush: "applied", hostedPostchecks: "passed",
    broadTableUpdate: "not_granted", modelExecution: "unchanged" })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z0-9_]{1,100}(?::[0-9]+)?$/u.test(error.message)
    ? error.message : "HOSTED_VERIFIER_LOCK_GRANT_MIGRATION_FAILED";
  process.stderr.write(`${JSON.stringify({ phase, error: message })}\n`);
  process.exitCode = 1;
});
