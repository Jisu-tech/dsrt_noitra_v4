import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 176;
const BASELINE_VERSION = "20261127000013";
const VERSION = "20261127000014";
const MIGRATION = `${VERSION}_openrouter_route_fact_candidates.sql`;
const RECORD_RPC = "private.record_registry_openrouter_route_fact_candidates_v1(uuid,uuid,bigint,jsonb)";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function databaseUrl(value, expectedRole) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${REF}.supabase.co`;
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  const role = pooler ? `${expectedRole}.${REF}` : expectedRole;
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || (!direct && !pooler) || username !== role || pooler && url.port !== "5432") fail("DATABASE_URL_TARGET_INVALID");
  return value;
}

function adminTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  if (ref !== REF || confirmation !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  if (!process.env.NOITRA_DB_SSL_CA_FILE) fail("DATABASE_CA_FILE_REQUIRED");
  return { adminUrl: databaseUrl(process.env.SUPABASE_DB_ADMIN_URL, "postgres"),
    workerUrl: databaseUrl(process.env.WORKER_DATABASE_URL, "noitra_worker_login"), caFile: process.env.NOITRA_DB_SSL_CA_FILE };
}

function runCli(args, adminUrl) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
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
  if (files.length !== 1 || files[0] !== MIGRATION) fail("UNEXPECTED_MIGRATION_SET");
}

async function verify(url, ca, applicationName, admin = false) {
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
  let connected = false;
  try {
    await client.connect(); connected = true;
    const result = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_openrouter_route_fact_candidates') is not null as candidate_table,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_openrouter_route_fact_candidates'::regclass) as rls_enabled,
      to_regprocedure($1) is not null as record_rpc,
      has_function_privilege(current_user,$1,'EXECUTE') as caller_can_execute,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      not has_table_privilege(current_user,'public.registry_openrouter_route_fact_candidates','SELECT') as direct_table_read_denied,
      not has_table_privilege(current_user,'public.registry_openrouter_route_fact_candidates','INSERT') as direct_table_write_denied`, [RECORD_RPC]);
    const row = result.rows[0];
    const major = Number(String(row?.server_version).split(".", 1)[0]);
    if (row?.db !== "postgres" || row.role !== (admin ? "postgres" : "noitra_worker_login") || major !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== VERSION
      || row.candidate_table !== true || row.rls_enabled !== true || row.record_rpc !== true || row.rpc_owner !== true
      || admin && row.caller_can_execute !== true
      || !admin && (row.caller_can_execute !== true || row.direct_table_read_denied !== true || row.direct_table_write_denied !== true)) {
      fail("HOSTED_POST_PUSH_POSTCONDITION_FAILED");
    }
    return { role: row.role, serverVersion: row.server_version, migrationCount: Number(row.migration_count),
      routeFactCandidateTable: true, rlsEnabled: true, workerFencedRpcExecute: !admin || row.caller_can_execute,
      directWorkerTableAccessDenied: admin || row.direct_table_read_denied && row.direct_table_write_denied };
  } finally { if (connected) await client.end(); }
}

async function main() {
  const { adminUrl, workerUrl, caFile } = adminTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  phase = "baseline_check";
  const baselineClient = new Client({ connectionString: adminUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-openrouter-route-fact-candidates-pre-push" });
  let connected = false;
  try {
    await baselineClient.connect(); connected = true;
    const result = await baselineClient.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_openrouter_route_fact_candidates') is null as table_absent,
      to_regprocedure($1) is null as rpc_absent`, [RECORD_RPC]);
    const row = result.rows[0];
    if (row?.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.table_absent !== true || row.rpc_absent !== true) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  } finally { if (connected) await baselineClient.end(); }

  phase = "cli_load_check";
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply";
  runCli(["db", "push"], adminUrl);
  phase = "post_push_check";
  const [admin, worker] = await Promise.all([
    verify(adminUrl, ca, "noitra-openrouter-route-fact-candidates-post-push", true),
    verify(workerUrl, ca, "noitra-openrouter-route-fact-candidates-worker-check"),
  ]);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION,
    adminPostcondition: admin, workerPostcondition: worker, onlyExpectedMigrationApplied: true })}\n`);
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z_]{1,32}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "OPENROUTER_ROUTE_FACT_CANDIDATE_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
