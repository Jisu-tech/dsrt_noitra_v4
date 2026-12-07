import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261129000002";
const NAME = `${VERSION}_context_attachment_index_publish.sql`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("STRICT_TLS_ADMIN_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) fail("DATABASE_URL_TARGET_INVALID");
  return { connectionString, caFile };
}

function cli(args, connectionString) {
  const cliPath = resolve("node_modules/supabase/dist/supabase.js");
  const result = spawnSync(process.execPath, [cliPath, ...args, "--workdir", process.cwd(),
    "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const migrations = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== NAME) fail("UNEXPECTED_MIGRATION_SET");
}

async function inspect(connectionString, ca, applied) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-context-attachment-index-migration-guard" });
  try {
    await client.connect();
    const row = (await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regprocedure('private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)') is not null as function_present,
      case when to_regprocedure('private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)') is null then false
        else has_function_privilege('noitra_worker','private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)','EXECUTE') end as worker_execute,
      case when to_regprocedure('private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)') is null then false
        else not has_function_privilege('noitra_web','private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)','EXECUTE') end as web_denied,
      case when to_regprocedure('private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)') is null then false
        else (select pg_get_userbyid(p.proowner)='noitra_rpc_owner' and p.prosecdef
          and p.proconfig @> array['search_path=""'] from pg_proc p
          where p.oid=to_regprocedure('private.publish_context_attachment_index(uuid,uuid,uuid,uuid,uuid,bigint,integer,jsonb,text,jsonb,bytea,text)')) end as function_hardening`)).rows[0];
    const expectedCount = applied ? 202 : 201;
    const expectedVersion = applied ? VERSION : "20261129000001";
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== expectedCount || row.latest !== expectedVersion
      || row.function_present !== applied) fail(applied ? "HOSTED_MIGRATION_POSTCHECK_FAILED" : "HOSTED_BASELINE_MISMATCH");
    if (applied && (row.worker_execute !== true || row.web_denied !== true || row.function_hardening !== true)) fail("HOSTED_PRIVILEGE_POSTCHECK_FAILED");
    return { serverVersion: row.version, migrationCount: Number(row.migration_count), latestVersion: row.latest };
  } finally { await client.end(); }
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  const before = await inspect(connectionString, ca, false);
  cli(["db", "push", "--dry-run"], connectionString);
  const dryRun = await inspect(connectionString, ca, false);
  if (dryRun.latestVersion !== before.latestVersion || dryRun.migrationCount !== before.migrationCount) fail("HOSTED_BASELINE_CHANGED_BEFORE_PUSH");
  cli(["db", "push"], connectionString);
  const after = await inspect(connectionString, ca, true);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, ...after, migration: NAME,
    dryRunSet: [NAME], applied: true, strictTls: true, privilegeChecks: "passed" })}\n`);
}

main().catch((error) => {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message) ? error.message : "HOSTED_MIGRATION_PUSH_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
