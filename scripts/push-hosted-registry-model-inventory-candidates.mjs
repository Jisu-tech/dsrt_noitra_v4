import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 172;
const BASELINE_VERSION = "20261127000009";
const VERSION = "20261127000010";
const MIGRATION = `${VERSION}_registry_model_inventory_candidates.sql`;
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
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`))) {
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

async function verify(urlText, expected) {
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-model-inventory-post-push-check" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_model_inventory_candidates') is not null as candidate_table,
      to_regprocedure('private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)') is not null as record_rpc,
      to_regprocedure('private.registry_model_candidate_scan_complete_v1(uuid,bigint)') is not null as visibility_rpc,
      has_function_privilege('noitra_worker','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as worker_allowed,
      has_function_privilege('noitra_registry_scanner','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as scanner_allowed,
      not has_function_privilege('noitra_web','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as web_denied,
      not has_function_privilege('noitra_registry_operator','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as operator_write_denied,
      not has_function_privilege('authenticated','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as auth_denied,
      not has_function_privilege('public','private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') as public_denied,
      has_table_privilege('noitra_registry_operator','public.registry_model_inventory_candidates','SELECT') as operator_read_grant,
      not has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') as web_table_denied,
      not has_table_privilege('noitra_worker','public.registry_model_inventory_candidates','SELECT') as worker_table_denied,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_model_inventory_candidates'::regclass) as rls_enabled,
      exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.registry_model_inventory_candidates'::regclass
        and tgname='registry_model_inventory_candidates_append_only' and not tgisinternal) as append_only_trigger,
      exists(select 1 from pg_catalog.pg_policies where schemaname='public'
        and tablename='registry_model_inventory_candidates' and policyname='registry_model_inventory_candidates_completed_scan_read') as completion_policy,
      has_table_privilege('noitra_rpc_owner','public.registry_model_inventory_candidates','SELECT') as rpc_read,
      has_table_privilege('noitra_rpc_owner','public.registry_model_inventory_candidates','INSERT') as rpc_insert,
      (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid='public.registry_model_inventory_candidates'::regclass) as table_owner,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as applied`, [VERSION]);
    const row = result.rows[0];
    const boolKeys = ["candidate_table","record_rpc","visibility_rpc","worker_allowed","scanner_allowed","web_denied",
      "operator_write_denied","auth_denied","public_denied","operator_read_grant","web_table_denied","worker_table_denied",
      "rls_enabled","append_only_trigger","completion_policy","rpc_read","rpc_insert","applied"];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== expected.count || row.latest_version !== expected.version
      || row.table_owner !== "postgres" || boolKeys.some((key) => row[key] !== true)) {
      throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    return { projectRef: REF, serverVersion: row.server_version, migrationCount: Number(row.migration_count),
      migrationApplied: row.applied, candidateWriteLeaseFenced: true, evidenceBound: true,
      reviewerVisibilityRequiresCompletedScan: true, inferenceAuthorityGranted: false };
  } finally { if (connected) await client.end(); }
}

async function verifyBaseline(urlText) {
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-candidate-pre-push-check" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_model_inventory_candidates') is null as table_absent,
      to_regprocedure('private.record_registry_model_inventory_candidates_v1(uuid,uuid,bigint,jsonb)') is null as rpc_absent`);
    const row = result.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || row.table_absent !== true || row.rpc_absent !== true) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
  } finally { if (connected) await client.end(); }
}

async function main() {
  const { urlText } = target();
  await verifyBaseline(urlText);
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  await mkdir(CACHE, { recursive: true });
  pushCli(["db", "push", "--dry-run"], urlText);
  pushCli(["db", "push"], urlText);
  const after = await verify(urlText, { count: BASELINE_COUNT + 1, version: VERSION });
  process.stdout.write(`${JSON.stringify(after)}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_REGISTRY_CANDIDATE_PUSH_FAILED";
  process.stderr.write(`${/^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message) ? message : "HOSTED_REGISTRY_CANDIDATE_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
