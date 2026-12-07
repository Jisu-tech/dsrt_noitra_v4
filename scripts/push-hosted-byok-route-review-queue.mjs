import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const expectedProjectRef = "moikmkmowvizespxikas";
const migrationName = "20261127000001_byok_route_review_queue_operator.sql";
const migrationVersion = migrationName.slice(0, 14);
const cacheHome = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function requireValue(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name}_REQUIRED`);
  return value;
}

function validateTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmedRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = requireValue(process.env.SUPABASE_DB_ADMIN_URL, "SUPABASE_DB_ADMIN_URL");
  if (ref !== expectedProjectRef || confirmedRef !== expectedProjectRef) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  const direct = parsed.hostname === `db.${ref}.supabase.co`;
  const pooler = parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`;
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.pathname !== "/postgres"
    || !(direct || pooler) || pooler && parsed.port !== "5432") throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { ref, databaseUrl };
}

function runCli(args, databaseUrl) {
  const cliEntry = resolve("node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath,
    [cliEntry, ...args, "--workdir", process.cwd(), "--db-url", databaseUrl, "--skip-vault", "--yes"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: cacheHome } });
  if (result.error) throw new Error("SUPABASE_CLI_START_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const stage = args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED";
    const password = new URL(databaseUrl).password;
    let safeOutput = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]")
      .replaceAll(databaseUrl, "[redacted]");
    if (password) safeOutput = safeOutput.replaceAll(password, "[redacted]")
      .replaceAll(decodeURIComponent(password), "[redacted]");
    const safeDetail = safeOutput
      .replace(/[^A-Za-z0-9_.: /-]/gu, " ")
      .split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${stage}${safeDetail ? `:${safeDetail}` : ""}`);
  }
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (found.length !== 1 || found[0] !== migrationName) throw new Error("UNEXPECTED_MIGRATION_SET");
  return output;
}

async function verifyHosted(ref, databaseUrl) {
  const caFile = requireValue(process.env.NOITRA_DB_SSL_CA_FILE, "NOITRA_DB_SSL_CA_FILE");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, query_timeout: 10_000,
    application_name: "noitra-byok-route-review-post-push-check" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`select current_database() as database_name,
      current_user as database_role, current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as migration_applied,
      to_regprocedure('private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)') is not null as function_present,
      has_function_privilege('postgres', 'private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)', 'EXECUTE') as admin_can_execute,
      has_function_privilege('noitra_registry_operator', 'private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)', 'EXECUTE') as operator_can_execute,
      has_function_privilege('noitra_web', 'private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)', 'EXECUTE') as web_can_execute,
      has_function_privilege('noitra_worker', 'private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)', 'EXECUTE') as worker_can_execute,
      has_function_privilege('authenticated', 'private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)', 'EXECUTE') as authenticated_can_execute`,
    [migrationVersion]);
    const row = result.rows[0];
    if (row.database_name !== "postgres" || row.database_role !== "postgres"
      || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || !row.migration_applied || !row.function_present || !row.admin_can_execute || !row.operator_can_execute
      || row.web_can_execute || row.worker_can_execute || row.authenticated_can_execute) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    await client.query("begin read only");
    transactionOpen = true;
    const queueResult = await client.query("select private.list_byok_route_review_queue_v1(null, null, 1) as queue");
    const queue = queueResult.rows[0]?.queue;
    if (!queue || queue.schemaVersion !== 1 || !Array.isArray(queue.requests) || queue.requests.length > 1) {
      throw new Error("HOSTED_QUEUE_CALL_FAILED");
    }
    await client.query("rollback");
    transactionOpen = false;
    return { projectRef: ref, serverVersion: row.server_version, migrationCount: Number(row.migration_count),
      migrationApplied: true, queueCallSucceeded: true, queueRequestCount: queue.requests.length,
      hasMore: queue.hasMore };
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

async function main() {
  const { ref, databaseUrl } = validateTarget();
  const cli = resolve("node_modules/supabase/dist/supabase.js");
  await readFile(cli);
  await mkdir(cacheHome, { recursive: true });
  runCli(["db", "push", "--dry-run"], databaseUrl);
  runCli(["db", "push"], databaseUrl);
  const verified = await verifyHosted(ref, databaseUrl);
  process.stdout.write(`${JSON.stringify(verified)}\n`);
}

await main().catch((error) => {
  process.stderr.write(`${error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}:[A-Za-z0-9_.: /-]{0,180}$/u.test(error.message)
      ? error.message : "HOSTED_BYOK_QUEUE_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
