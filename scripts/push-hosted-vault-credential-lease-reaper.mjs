import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 175;
const BASELINE_VERSION = "20261127000012";
const VERSION = "20261127000013";
const MIGRATION = `${VERSION}_vault_credential_lease_reaper.sql`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const RPC = "private.expire_execution_vault_credential_leases_v1(integer)";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText, caFile };
}

function workerDatabaseUrl(ref) {
  const value = process.env.WORKER_DATABASE_URL;
  if (!value) fail("WORKER_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${ref}.supabase.co`;
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  const expected = pooler ? `noitra_worker_login.${ref}` : "noitra_worker_login";
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || (!direct && !pooler) || username !== expected || (pooler && url.port !== "5432")) {
    fail("WORKER_DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

function runCli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) {
    const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const password = new URL(urlText).password;
    let safe = raw.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(urlText, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const migrations = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== MIGRATION) fail("UNEXPECTED_MIGRATION_SET");
}

async function main() {
  const { ref, urlText, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const workerUrl = workerDatabaseUrl(ref);
  await mkdir(CACHE, { recursive: true });
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-vault-credential-lease-reaper-push" });
  let connected = false;
  try {
    phase = "baseline_check";
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as rpc_absent`, [RPC]);
    const row = baseline.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.rpc_absent !== true) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  } finally { if (connected) await client.end(); }

  phase = "cli_load_check";
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], urlText);
  phase = "migration_apply";
  runCli(["db", "push"], urlText);

  phase = "post_push_check";
  const post = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-vault-credential-lease-reaper-post-push" });
  let postConnected = false;
  try {
    await post.connect(); postConnected = true;
    const result = await post.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_exec,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
      not has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') as scanner_denied,
      not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as auth_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_function_privilege('public',$1,'EXECUTE') as public_denied,
      exists(select 1 from supabase_migrations.schema_migrations where version=$2) as migration_applied`, [RPC, VERSION]);
    const row = result.rows[0];
    const checks = ["rpc", "worker_exec", "web_denied", "operator_denied", "scanner_denied", "publisher_denied",
      "auth_denied", "anon_denied", "public_denied", "migration_applied"];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== VERSION
      || row.rpc_owner !== "noitra_rpc_owner" || checks.some((key) => row[key] !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.server_version,
      migrationCount: Number(row.migration_count), migrationApplied: true, rpcOwner: row.rpc_owner,
      workerOnlyExecutionGrant: true, secretValuesReturned: false })}\n`);
  } finally { if (postConnected) await post.end(); }

  phase = "worker_rpc_runtime_check";
  const worker = new Client({ connectionString: workerUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-vault-credential-lease-reaper-worker-check" });
  let workerConnected = false;
  try {
    await worker.connect(); workerConnected = true;
    const identity = await worker.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,has_function_privilege(current_user,$1,'EXECUTE') as can_reap`, [RPC]);
    const row = identity.rows[0];
    if (row.db !== "postgres" || row.role !== "noitra_worker_login"
      || Number(String(row.server_version).split(".", 1)[0]) !== 17 || row.can_reap !== true) fail("WORKER_RPC_IDENTITY_CHECK_FAILED");
    const result = await worker.query(`select private.expire_execution_vault_credential_leases_v1(100) as expired`);
    const expired = result.rows[0]?.expired;
    if (!Number.isInteger(expired) || expired < 0 || expired > 100) fail("WORKER_REAPER_RECEIPT_INVALID");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, workerRole: row.role,
      workerRpcRuntimeVerified: true, expiredLeaseCount: expired, secretValuesReturned: false })}\n`);
  } finally { if (workerConnected) await worker.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : "HOSTED_VAULT_CREDENTIAL_LEASE_REAPER_PUSH_FAILED";
  process.stderr.write(`${phase}:${message}\n`);
  process.exitCode = 1;
});
