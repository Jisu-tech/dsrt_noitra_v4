import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const migrationName = "20261127000003_registry_scan_capture_fencing.sql";
const migrationVersion = migrationName.slice(0, 14);
const cacheHome = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = process.env.SUPABASE_DB_ADMIN_URL;
  if (ref !== projectRef || confirmation !== projectRef) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!databaseUrl) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${ref}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`))
    || (parsed.hostname.endsWith(".pooler.supabase.com") && parsed.port !== "5432")) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, databaseUrl };
}

function cli(args, databaseUrl) {
  const entry = resolve("node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath,
    [entry, ...args, "--workdir", process.cwd(), "--db-url", databaseUrl, "--skip-vault", "--yes"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: cacheHome } });
  if (result.error) throw new Error("SUPABASE_CLI_START_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const parsed = new URL(databaseUrl);
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(databaseUrl, "[redacted]");
    const password = parsed.password;
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const migrations = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== migrationName) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function verify(ref, databaseUrl) {
  const caPath = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caPath) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caPath, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-scan-migration-post-push-check" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      to_regprocedure('private.renew_registry_sync_job(uuid,uuid,bigint,integer)') is not null as renew_rpc,
      to_regprocedure('private.read_registry_scan_manifests(uuid,uuid,bigint)') is not null as manifest_rpc,
      to_regprocedure('private.record_registry_capture_page(uuid,uuid,bigint,jsonb)') is not null as record_rpc,
      (select attnotnull=false from pg_catalog.pg_attribute where attrelid='public.registry_staging_pages'::regclass and attname='item_count' and not attisdropped) as unknown_count_allowed,
      has_function_privilege('noitra_worker','private.renew_registry_sync_job(uuid,uuid,bigint,integer)','EXECUTE') as worker_renew,
      has_function_privilege('noitra_worker','private.read_registry_scan_manifests(uuid,uuid,bigint)','EXECUTE') as worker_read,
      has_function_privilege('noitra_worker','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_record,
      not has_function_privilege('noitra_web','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as web_denied,
      not has_function_privilege('authenticated','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as authenticated_denied,
      not has_function_privilege('public','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as public_denied,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as migration_applied`, [migrationVersion]);
    const row = result.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.ledger_count) !== 166 || row.latest_migration !== migrationVersion || row.migration_applied !== true
      || Object.entries(row).some(([key, value]) => ["renew_rpc", "manifest_rpc", "record_rpc", "unknown_count_allowed", "worker_renew", "worker_read", "worker_record", "web_denied", "authenticated_denied", "public_denied"].includes(key) && value !== true)) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    return { projectRef: ref, serverVersion: row.server_version, migrationCount: Number(row.ledger_count),
      migrationApplied: true, workerScannerRpcs: true, publicWebAndAuthenticatedDenied: true };
  } finally {
    if (connected) await client.end();
  }
}

async function main() {
  const { ref, databaseUrl } = target();
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  await mkdir(cacheHome, { recursive: true });
  cli(["db", "push", "--dry-run"], databaseUrl);
  cli(["db", "push"], databaseUrl);
  process.stdout.write(`${JSON.stringify(await verify(ref, databaseUrl))}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_REGISTRY_MIGRATION_PUSH_FAILED";
  if (/^[A-Z][A-Z0-9_]{0,100}$/u.test(message) || /^[A-Z][A-Z0-9_]{0,100}:[A-Za-z0-9_.: /-]{0,180}$/u.test(message)) {
    process.stderr.write(`${message}\n`);
  } else process.stderr.write("HOSTED_REGISTRY_MIGRATION_PUSH_FAILED\n");
  process.exitCode = 1;
});
