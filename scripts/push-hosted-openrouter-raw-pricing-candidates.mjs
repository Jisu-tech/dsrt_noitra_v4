import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 177;
const BASELINE_VERSION = "20261127000014";
const VERSION = "20261127000015";
const MIGRATION = `${VERSION}_openrouter_raw_pricing_candidate_values.sql`;
const VALIDATOR = "private.valid_registry_openrouter_route_fact_candidate_v1(jsonb)";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function databaseUrl(value, expectedRole) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${REF}.supabase.co`;
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || (!direct && !pooler) || username !== (pooler ? `${expectedRole}.${REF}` : expectedRole)
    || pooler && url.port !== "5432") fail("DATABASE_URL_TARGET_INVALID");
  return value;
}

async function connect(url, ca, name) {
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: name });
  await client.connect();
  return client;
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

async function verify(url, ca, expectedRole) {
  const client = await connect(url, ca, "noitra-openrouter-raw-pricing-post-push");
  try {
    if (expectedRole === "noitra_worker_login") {
      const { rows: [worker] } = await client.query("select current_user as role,current_setting('server_version') as server_version");
      if (worker?.role !== expectedRole || Number(String(worker.server_version).split(".", 1)[0]) !== 17) fail("WORKER_CONNECTION_CHECK_FAILED");
      return { role: worker.role, connected: true };
    }
    const { rows: [row] } = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as owner,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied`, [VALIDATOR]);
    if (row?.role !== expectedRole || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== VERSION || row.owner !== true
      || row.worker_denied !== true || row.web_denied !== true || row.authenticated_denied !== true || row.anon_denied !== true) {
      fail("POST_PUSH_ROLE_OR_LEDGER_CHECK_FAILED");
    }
    return { role: row.role, migrationCount: Number(row.migration_count), validatorOwnedByRpcOwner: true,
      workerWebAndAuthenticatedExecutionDenied: true };
  } finally { await client.end(); }
}

async function main() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  if (ref !== REF || confirmation !== REF || !process.env.NOITRA_DB_SSL_CA_FILE) fail("PROJECT_OR_CA_CONFIRMATION_REQUIRED");
  const adminUrl = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL, "postgres");
  const workerUrl = databaseUrl(process.env.WORKER_DATABASE_URL, "noitra_worker_login");
  const ca = await readFile(process.env.NOITRA_DB_SSL_CA_FILE, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  phase = "baseline_check";
  const admin = await connect(adminUrl, ca, "noitra-openrouter-raw-pricing-pre-push");
  try {
    const { rows: [row] } = await admin.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as validator_present`, [VALIDATOR]);
    if (row?.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17 || row.validator_present !== true) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    if (Number(row.migration_count) === BASELINE_COUNT + 1 && row.latest_version === VERSION) {
      phase = "post_push_check";
      const roles = await Promise.all([verify(adminUrl, ca, "postgres"), verify(workerUrl, ca, "noitra_worker_login")]);
      process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, roles, exactMigrationOnly: true, alreadyApplied: true })}\n`);
      return;
    }
    if (Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  } finally { await admin.end(); }
  phase = "cli_load_check";
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_dry_run"; runCli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply"; runCli(["db", "push"], adminUrl);
  phase = "post_push_check";
  const roles = await Promise.all([verify(adminUrl, ca, "postgres"), verify(workerUrl, ca, "noitra_worker_login")]);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, roles, exactMigrationOnly: true })}\n`);
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[A-Za-z0-9_]{1,32}$/u.test(error.code) ? error.code.toUpperCase() : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "OPENROUTER_RAW_PRICING_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
