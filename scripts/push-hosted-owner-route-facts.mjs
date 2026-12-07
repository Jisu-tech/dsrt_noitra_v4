import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261127000017";
const BASELINE_COUNT = 179;
const BASELINE_VERSION = "20261127000016";
const MIGRATION = `${VERSION}_owner_authenticated_openrouter_route_facts.sql`;
const RPC = "private.list_registry_openrouter_route_facts_for_owner_v1(uuid,uuid)";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function databaseUrl(value, role) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || url.hostname.endsWith(".pooler.supabase.com") && username === `${role}.${REF}` && url.port === "5432")) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

function repairMigrationWithCli(adminUrl) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"),
    "--workdir", process.cwd(), "migration", "repair", VERSION, "--status", "applied",
    "--db-url", adminUrl, "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1",
      SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) {
    const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const password = new URL(adminUrl).password;
    let safe = raw.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(adminUrl, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    if (detail) process.stderr.write(`SANITIZED_MIGRATION_REPAIR_FAILURE:${detail.replace(/[^A-Za-z0-9_-]+/gu, "_").slice(0, 500)}\n`);
    fail(`SUPABASE_MIGRATION_REPAIR_FAILED${detail ? `:${detail}` : ""}`);
  }
}

async function connect(url, ca, applicationName) {
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
  await client.connect();
  return client;
}

async function repairLedgerExactly(adminUrl, ca) {
  const client = await connect(adminUrl, ca, "noitra-owner-route-facts-ledger-repair");
  let inTransaction = false;
  try {
    await client.query("begin"); inTransaction = true;
    await client.query("set transaction isolation level serializable");
    await client.query("lock table supabase_migrations.schema_migrations in exclusive mode");
    const current = await client.query(`select count(*)::integer as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as version_exists,
      to_regprocedure($2) is not null as rpc_present
      from supabase_migrations.schema_migrations`, [VERSION, RPC]);
    const row = current.rows[0];
    if (Number(row.migration_count) === BASELINE_COUNT + 1 && row.latest_version === VERSION
      && row.version_exists === true && row.rpc_present === true) {
      await client.query("commit"); inTransaction = false; return "already_applied";
    }
    if (Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.version_exists !== false || row.rpc_present !== true) fail("MIGRATION_LEDGER_REPAIR_BASELINE_MISMATCH");
    await client.query(`insert into supabase_migrations.schema_migrations(version,statements,name)
      values($1::text,null,$2::text)`, [VERSION, MIGRATION.replace(/^\d{14}_|\.sql$/gu, "")]);
    await client.query("commit"); inTransaction = false;
    return "exact_sql_fallback";
  } catch (error) {
    if (inTransaction) { try { await client.query("rollback"); } catch { /* preserve original error */ } }
    throw error;
  } finally { await client.end(); }
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const adminUrl = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL, "postgres");
  const webUrl = databaseUrl(process.env.WEB_DATABASE_URL, "noitra_web_login");
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("DATABASE_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });

  const migration = await readFile(resolve("supabase/migrations", MIGRATION), "utf8");

  phase = "baseline_check";
  const baselineClient = await connect(adminUrl, ca, "noitra-owner-route-facts-pre-push");
  try {
    const result = await baselineClient.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_openrouter_route_fact_candidates') is not null as candidate_table,
      to_regprocedure($1) is null as rpc_missing`, [RPC]);
    const row = result.rows[0];
    const validHistory = Number(row.migration_count) === BASELINE_COUNT && row.latest_version === BASELINE_VERSION
      || Number(row.migration_count) === BASELINE_COUNT + 1 && row.latest_version === VERSION;
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || !validHistory || row.candidate_table !== true) fail("HOSTED_BASELINE_MISMATCH");
  } finally { await baselineClient.end(); }

  phase = "cli_check"; await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_apply";
  const apply = await connect(adminUrl, ca, "noitra-owner-route-facts-migration-apply");
  try {
    const state = await apply.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as rpc_present`, [RPC]);
    const current = state.rows[0];
    const isBaseline = Number(current.migration_count) === BASELINE_COUNT && current.latest_version === BASELINE_VERSION
      && current.rpc_present === false;
    const isAppliedUnledgered = Number(current.migration_count) === BASELINE_COUNT
      && current.latest_version === BASELINE_VERSION && current.rpc_present === true;
    const isFullyApplied = Number(current.migration_count) === BASELINE_COUNT + 1
      && current.latest_version === VERSION && current.rpc_present === true;
    if (!isBaseline && !isAppliedUnledgered && !isFullyApplied) fail("HOSTED_BASELINE_CHANGED_BEFORE_APPLY");
    if (isBaseline) await apply.query(migration);
    const applied = await apply.query(`select to_regprocedure($1) is not null as rpc_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_allowed,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_candidates','SELECT') as direct_read_denied`, [RPC]);
    const row = applied.rows[0];
    if (row.rpc_present !== true || row.rpc_owner !== "noitra_rpc_owner" || row.web_allowed !== true
      || row.worker_denied !== true || row.direct_read_denied !== true) fail("MIGRATION_PRIVILEGE_VERIFY_FAILED");
  } finally { await apply.end(); }

  phase = "migration_ledger_repair";
  const ledgerCheck = await connect(adminUrl, ca, "noitra-owner-route-facts-ledger-check");
  let needsRepair = false;
  try {
    const result = await ledgerCheck.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    needsRepair = Number(result.rows[0]?.migration_count) === BASELINE_COUNT
      && result.rows[0]?.latest_version === BASELINE_VERSION;
    if (!needsRepair && (Number(result.rows[0]?.migration_count) !== BASELINE_COUNT + 1
      || result.rows[0]?.latest_version !== VERSION)) fail("MIGRATION_LEDGER_UNEXPECTED_STATE");
  } finally { await ledgerCheck.end(); }
  let ledgerRepairMethod = "not_needed";
  if (needsRepair) {
    try { repairMigrationWithCli(adminUrl); ledgerRepairMethod = "supabase_cli"; }
    catch { ledgerRepairMethod = await repairLedgerExactly(adminUrl, ca); }
  }

  phase = "hosted_acl_check";
  const client = await connect(adminUrl, ca, "noitra-owner-route-facts-post-push");
  let owner;
  try {
    const result = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as rpc_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_allowed,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_candidates','SELECT') as direct_read_denied,
      (select count(*)::integer from public.registry_openrouter_route_fact_candidates) as candidates`, [RPC]);
    const row = result.rows[0];
    if (row.role !== "postgres" || Number(row.migration_count) !== BASELINE_COUNT + 1
      || row.latest_version !== VERSION || row.rpc_present !== true || row.rpc_owner !== "noitra_rpc_owner"
      || [row.web_allowed, row.worker_denied, row.operator_denied, row.authenticated_denied, row.anon_denied,
        row.direct_read_denied].some((value) => value !== true) || Number(row.candidates) !== 477) {
      fail("HOSTED_POST_PUSH_ACL_OR_LEDGER_CHECK_FAILED");
    }
    const found = await client.query(`select membership.user_id,membership.workspace_id from public.memberships membership
      join public.workspaces workspace on workspace.id=membership.workspace_id
      join auth.users account on account.id=membership.user_id
      where membership.role='owner' and membership.state='active' and workspace.state='active'
        and account.email_confirmed_at is not null order by membership.created_at limit 1`);
    if (found.rows.length !== 1) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
    owner = found.rows[0];
  } finally { await client.end(); }

  phase = "restricted_web_readback";
  const web = await connect(webUrl, ca, "noitra-owner-route-facts-web-readback");
  try {
    const result = await web.query(`select current_user as role,
      private.list_registry_openrouter_route_facts_for_owner_v1($1::uuid,$2::uuid) as facts`,
    [owner.user_id, owner.workspace_id]);
    const facts = result.rows[0]?.facts;
    if (!new Set(["noitra_web_login", `noitra_web_login.${REF}`]).has(String(result.rows[0]?.role))
      || facts?.status !== "available"
      || facts?.scan?.candidateCount !== 477 || facts.entries?.length !== 477 || facts.routeAuthorityGranted !== false) {
      fail("RESTRICTED_WEB_READBACK_INVALID");
    }
  } finally { await web.end(); }
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: VERSION, serverMajor: 17, ledgerRepairMethod,
    candidateCount: 477, webOwnerProjection: true, directTableReadDenied: true, routeAuthorityGranted: false })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9 _-]{1,220})?$/u.test(error.message)
    ? error.message : "OWNER_ROUTE_FACT_PUSH_FAILED";
  process.stderr.write(`${message}:${phase}\n`);
  process.exitCode = 1;
});
