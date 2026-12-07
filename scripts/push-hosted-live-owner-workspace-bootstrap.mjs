import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const MIGRATION = "20261130000014_live_owner_workspace_bootstrap.sql";
const VERSION = MIGRATION.slice(0, 14);
const PRIOR_VERSION = "20261130000013";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let activeStage = "STARTUP";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  if (ref !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (typeof urlText !== "string" || !urlText) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  const validTarget = url.hostname === `db.${REF}.supabase.co`
    || url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432";
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres" || !validTarget) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText };
}

function transactionBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

function runCli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"],
  { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE } });
  if (result.error || result.status !== 0) {
    const password = new URL(urlText).password;
    let detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
      .replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(urlText, "[redacted]");
    if (password) detail = detail.replaceAll(password, "[redacted]");
    detail = detail.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u)
      .map((line) => line.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const migrations = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== MIGRATION) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function main() {
  activeStage = "TARGET_VALIDATION";
  const { ref, urlText } = target();
  activeStage = "TLS_VALIDATION";
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (typeof caFile !== "string" || !caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  activeStage = "MIGRATION_READ";
  const body = transactionBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8"));
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, query_timeout: 20_000, application_name: "noitra-live-owner-workspace-bootstrap" });
  let connected = false;
  let transactionOpen = false;
  try {
    activeStage = "HOSTED_CONNECT";
    await client.connect();
    connected = true;
    activeStage = "HOSTED_BASELINE";
    const baselineResult = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regprocedure('private.create_first_owner_workspace_live_v1(uuid,text)') is not null as function_present`);
    const baseline = baselineResult.rows[0];
    if (baseline.db !== "postgres" || baseline.role !== "postgres"
      || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== 218 || baseline.latest !== PRIOR_VERSION || baseline.function_present) {
      throw new Error(`HOSTED_MIGRATION_BASELINE_MISMATCH:${baseline.db}:${baseline.role}:${baseline.server_version}:${baseline.migration_count}:${baseline.latest}:${baseline.function_present}`);
    }

    activeStage = "ROLLBACK_QUALIFICATION_BEGIN";
    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:live-owner-workspace-bootstrap',0))");
    activeStage = "MIGRATION_TRANSACTIONAL_APPLY";
    await client.query(body);
    activeStage = "RPC_GRANT_QUALIFICATION";
    const definition = await client.query(`select p.proowner=(select oid from pg_catalog.pg_roles where rolname='noitra_rpc_owner') as owner,
      has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_execute,
      not has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',p.oid,'EXECUTE') as auth_denied,
      not has_function_privilege('public',p.oid,'EXECUTE') as public_denied
      from pg_catalog.pg_proc p where p.oid=to_regprocedure('private.create_first_owner_workspace_live_v1(uuid,text)')`);
    const grants = definition.rows[0];
    if (!grants || Object.values(grants).some((value) => value !== true)) throw new Error("RPC_PRIVILEGE_BOUNDARY_FAILED");

    activeStage = "UNASSIGNED_USER_FIXTURE_LOOKUP";
    const actorResult = await client.query(`select u.id from auth.users u
      where u.email_confirmed_at is not null
        and not exists(select 1 from public.memberships m where m.user_id=u.id and m.state='active')
      order by u.created_at,u.id limit 1`);
    if (actorResult.rows.length !== 1) throw new Error("UNASSIGNED_CONFIRMED_OWNER_FIXTURE_NOT_AVAILABLE");
    const actorId = actorResult.rows[0].id;
    const workspaceName = `Live bootstrap qualification ${Date.now()}`;
    activeStage = "LIVE_BOOTSTRAP_BEHAVIOR";
    await client.query("set local role noitra_rpc_owner");
    const receiptResult = await client.query("select private.create_first_owner_workspace_live_v1($1::uuid,$2::text) as receipt",
      [actorId, workspaceName]);
    await client.query("reset role");
    const receipt = receiptResult.rows[0]?.receipt;
    if (receipt?.schemaVersion !== 1 || typeof receipt.workspaceId !== "string" || receipt.workspaceLabel !== workspaceName) {
      throw new Error("LIVE_WORKSPACE_BOOTSTRAP_RECEIPT_INVALID");
    }
    activeStage = "LIVE_BOOTSTRAP_INVARIANTS";
    const behavior = await client.query(`select
      exists(select 1 from public.workspaces w where w.id=$1::uuid and w.name=$2 and w.state='active') as workspace_created,
      exists(select 1 from public.memberships m where m.workspace_id=$1::uuid and m.user_id=$3::uuid
        and m.role='owner' and m.state='active') as owner_created,
      not exists(select 1 from public.mode_entitlements e where e.workspace_id=$1::uuid) as no_mode_entitlements,
      not exists(select 1 from public.budget_accounts b where b.workspace_id=$1::uuid) as no_budget,
      not exists(select 1 from public.credential_handles h where h.workspace_id=$1::uuid) as no_credentials,
      not exists(select 1 from public.registry_effective_route_bindings b where b.workspace_id=$1::uuid) as no_route_bindings`,
    [receipt.workspaceId, workspaceName, actorId]);
    if (!behavior.rows[0] || Object.values(behavior.rows[0]).some((value) => value !== true)) {
      throw new Error("LIVE_WORKSPACE_BOOTSTRAP_BEHAVIOR_FAILED");
    }
    activeStage = "ROLLBACK_BASELINE_CHECK";
    await client.query("rollback");
    transactionOpen = false;

    const rolledBack = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regprocedure('private.create_first_owner_workspace_live_v1(uuid,text)') is null as function_absent,
      not exists(select 1 from public.workspaces where name=$1) as qualification_workspace_absent`, [workspaceName]);
    if (Number(rolledBack.rows[0].migration_count) !== 218 || rolledBack.rows[0].latest !== PRIOR_VERSION
      || rolledBack.rows[0].function_absent !== true || rolledBack.rows[0].qualification_workspace_absent !== true) {
      throw new Error("MIGRATION_ROLLBACK_DID_NOT_RESTORE_BASELINE");
    }

    activeStage = "SUPABASE_DRY_RUN";
    await mkdir(CACHE, { recursive: true });
    runCli(["db", "push", "--dry-run"], urlText);
    activeStage = "SUPABASE_PUSH";
    runCli(["db", "push"], urlText);
    activeStage = "HOSTED_POSTCONDITION";
    const after = await client.query(`select current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      p.proowner=(select oid from pg_catalog.pg_roles where rolname='noitra_rpc_owner') as rpc_owner,
      has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_execute,
      not has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',p.oid,'EXECUTE') as auth_denied,
      not has_function_privilege('public',p.oid,'EXECUTE') as public_denied,
      to_regclass('private.execution_attempt_resource_settlements') is not null as settlement_schema_present,
      to_regclass('private.execution_lane_reservation_settlements') is not null as parent_settlement_present
      from pg_catalog.pg_proc p where p.oid=to_regprocedure('private.create_first_owner_workspace_live_v1(uuid,text)')`);
    const row = after.rows[0];
    if (Number(row.migration_count) !== 219 || row.latest !== VERSION
      || ["rpc_owner", "web_execute", "worker_denied", "auth_denied", "public_denied",
        "settlement_schema_present", "parent_settlement_present"].some((key) => row[key] !== true)) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    activeStage = "COMPLETE";
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.server_version,
      migrationCount: Number(row.migration_count), latestMigration: row.latest,
      rollbackBehaviorQualification: "passed", liveWorkspaceCreatesOwnerOnly: true,
      budgetOrEntitlementsCreated: false, providerOrRouteAuthorityCreated: false,
      restrictedRpcGrantsVerified: true, executionReleaseGateChanged: false })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

await main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_LIVE_WORKSPACE_BOOTSTRAP_FAILED";
  const sqlState = error && typeof error === "object" && "code" in error
    && typeof error.code === "string" && /^[A-Z0-9_]{5,10}$/u.test(error.code) ? error.code : "";
  const safeFailure = /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message)
    ? message : sqlState ? `HOSTED_SQL_${sqlState}` : "QUALIFICATION_FAILED";
  process.stderr.write(`${activeStage}:${safeFailure}\n`);
  process.exitCode = 1;
});
