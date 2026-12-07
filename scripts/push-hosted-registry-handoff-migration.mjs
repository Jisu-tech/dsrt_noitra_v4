import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const MIGRATION = "20261127000004_registry_capture_publication_handoff.sql";
const VERSION = MIGRATION.slice(0, 14);
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  if (ref !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText };
}

function pushCli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"],
  { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE } });
  if (result.error) throw new Error("SUPABASE_CLI_START_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const password = new URL(urlText).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(urlText, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (found.length !== 1 || found[0] !== MIGRATION) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function verify(ref, urlText) {
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-handoff-post-push-check" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_scan_completions') is not null as completions,
      to_regclass('public.registry_publication_jobs') is not null as publication_jobs,
      to_regclass('public.registry_publication_job_events') is not null as publication_events,
      to_regprocedure('private.finish_registry_sync_capture_v1(uuid,uuid,bigint)') is not null as finish_rpc,
      to_regprocedure('private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb)') is not null as record_rpc,
      has_function_privilege('noitra_worker','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as worker_finish,
      has_function_privilege('noitra_worker','private.record_registry_capture_page_v2(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_record,
      not has_function_privilege('noitra_worker','private.record_registry_capture_page(uuid,uuid,bigint,jsonb)','EXECUTE') as old_recorder_revoked,
      not has_function_privilege('noitra_web','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as web_denied,
      not has_function_privilege('authenticated','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as auth_denied,
      not has_function_privilege('public','private.finish_registry_sync_capture_v1(uuid,uuid,bigint)','EXECUTE') as public_denied,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as applied`, [VERSION]);
    const row = result.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== 167 || row.latest_version !== VERSION || row.applied !== true
      || ["completions","publication_jobs","publication_events","finish_rpc","record_rpc","worker_finish","worker_record","old_recorder_revoked","web_denied","auth_denied","public_denied"].some((key) => row[key] !== true)) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    return { projectRef: ref, serverVersion: row.version, migrationCount: Number(row.migration_count),
      migrationApplied: true, durableCaptureHandoff: true, unparsedEvidenceCannotPublish: true };
  } finally { if (connected) await client.end(); }
}

async function main() {
  const { ref, urlText } = target();
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  await mkdir(CACHE, { recursive: true });
  pushCli(["db", "push", "--dry-run"], urlText);
  pushCli(["db", "push"], urlText);
  process.stdout.write(`${JSON.stringify(await verify(ref, urlText))}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_REGISTRY_HANDOFF_PUSH_FAILED";
  process.stderr.write(`${/^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message) ? message : "HOSTED_REGISTRY_HANDOFF_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
