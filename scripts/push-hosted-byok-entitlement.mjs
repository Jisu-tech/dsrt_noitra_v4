import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const migrationName = "20261127000002_byok_entitlement_issuance.sql";
const migrationVersion = migrationName.slice(0, 14);
const signature = "private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)";
const cacheHome = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function required(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name}_REQUIRED`);
  return value;
}

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmedRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = required(process.env.SUPABASE_DB_ADMIN_URL, "SUPABASE_DB_ADMIN_URL");
  if (ref !== projectRef || confirmedRef !== projectRef) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  const validHost = parsed.hostname === `db.${ref}.supabase.co`
    || parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`;
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.pathname !== "/postgres"
    || !validHost || parsed.hostname.endsWith(".pooler.supabase.com") && parsed.port !== "5432") {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, databaseUrl };
}

function runCli(args, databaseUrl) {
  const entry = resolve("node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath,
    [entry, ...args, "--workdir", process.cwd(), "--db-url", databaseUrl, "--skip-vault", "--yes"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: cacheHome } });
  if (result.error) throw new Error("SUPABASE_CLI_START_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const password = new URL(databaseUrl).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(databaseUrl, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const migrations = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== migrationName) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function verify(ref, databaseUrl) {
  const caFile = required(process.env.NOITRA_DB_SSL_CA_FILE, "NOITRA_DB_SSL_CA_FILE");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-byok-entitlement-post-push-check" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`select current_database() as db, current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as migration_applied,
      to_regprocedure($2) is not null as function_present,
      has_function_privilege('postgres',$2,'EXECUTE') as admin_execute,
      has_function_privilege('noitra_registry_operator',$2,'EXECUTE') as operator_execute,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_execute,
      has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_execute,
      has_function_privilege('authenticated',$2,'EXECUTE') as authenticated_execute`,
    [migrationVersion, signature]);
    const row = result.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres"
      || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.ledger_count) !== 165 || !row.migration_applied || !row.function_present
      || !row.admin_execute || !row.operator_execute || row.web_execute || row.worker_execute || row.authenticated_execute) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    return { projectRef: ref, serverVersion: row.server_version, migrationCount: Number(row.ledger_count),
      migrationApplied: true, operatorExecute: true, webWorkerAuthenticatedDenied: true };
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

async function main() {
  const { ref, databaseUrl } = target();
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  await mkdir(cacheHome, { recursive: true });
  runCli(["db", "push", "--dry-run"], databaseUrl);
  runCli(["db", "push"], databaseUrl);
  process.stdout.write(`${JSON.stringify(await verify(ref, databaseUrl))}\n`);
}

await main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_BYOK_ENTITLEMENT_PUSH_FAILED";
  if (/^[A-Z][A-Z0-9_]{0,100}$/u.test(message)
    || /^[A-Z][A-Z0-9_]{0,100}:[A-Za-z0-9_.: /-]{0,180}$/u.test(message)) process.stderr.write(`${message}\n`);
  else process.stderr.write("HOSTED_BYOK_ENTITLEMENT_PUSH_FAILED\n");
  process.exitCode = 1;
});
