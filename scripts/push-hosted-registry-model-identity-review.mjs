import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 174;
const BASELINE_VERSION = "20261127000011";
const VERSION = "20261127000012";
const MIGRATION = `${VERSION}_registry_model_identity_review.sql`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const RPC = "private.review_registry_model_identity_candidates_v1(uuid,bigint,uuid,integer,text,text,uuid,text)";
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
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432"))) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { ref, urlText, caFile };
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
  await mkdir(CACHE, { recursive: true });
  const baselineClient = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-model-identity-review-pre-push" });
  let connected = false;
  try {
    phase = "baseline_check";
    await baselineClient.connect(); connected = true;
    const result = await baselineClient.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select count(*)::integer from public.provider_model_identities) as identity_count,
      to_regclass('public.registry_model_identity_reviews') is null as review_table_absent,
      to_regclass('public.registry_model_identity_evidence') is null as evidence_table_absent`);
    const row = result.rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION
      || Number(row.identity_count) !== 0 || row.review_table_absent !== true || row.evidence_table_absent !== true)
      fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  } finally { if (connected) await baselineClient.end(); }

  phase = "cli_load_check";
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], urlText);
  phase = "migration_apply";
  runCli(["db", "push"], urlText);

  phase = "post_push_check";
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-model-identity-review-post-push" });
  let postConnected = false;
  try {
    await client.connect(); postConnected = true;
    const result = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as review_rpc,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as rpc_owner,
      has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_allowed,
      has_function_privilege('postgres',$1,'EXECUTE') as postgres_allowed,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') as scanner_denied,
      not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as auth_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_function_privilege('public',$1,'EXECUTE') as public_denied,
      (select attnotnull=false from pg_catalog.pg_attribute where attrelid='public.provider_model_identities'::regclass
        and attname='family_id' and not attisdropped) as unknown_family_supported,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_model_identity_reviews'::regclass) as reviews_rls,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_model_identity_evidence'::regclass) as evidence_rls,
      has_table_privilege('noitra_rpc_owner','public.registry_model_identity_reviews','INSERT') as owner_review_insert,
      has_table_privilege('noitra_rpc_owner','public.registry_model_identity_evidence','INSERT') as owner_evidence_insert,
      not has_table_privilege('noitra_web','public.registry_model_identity_reviews','INSERT') as web_review_insert_denied,
      not has_table_privilege('noitra_worker','public.registry_model_identity_evidence','INSERT') as worker_evidence_insert_denied,
      not has_table_privilege('authenticated','public.registry_model_identity_reviews','SELECT') as auth_review_read_denied,
      not has_table_privilege('anon','public.registry_model_identity_evidence','SELECT') as anon_evidence_read_denied,
      (select count(*)::integer from public.provider_model_identities) as identity_count,
      exists(select 1 from supabase_migrations.schema_migrations where version=$2) as migration_applied`,
    [RPC, VERSION]);
    const row = result.rows[0];
    const booleans = ["review_rpc", "operator_allowed", "postgres_allowed", "web_denied", "worker_denied",
      "scanner_denied", "publisher_denied", "auth_denied", "anon_denied", "public_denied",
      "unknown_family_supported", "reviews_rls", "evidence_rls", "owner_review_insert", "owner_evidence_insert",
      "web_review_insert_denied", "worker_evidence_insert_denied", "auth_review_read_denied",
      "anon_evidence_read_denied", "migration_applied"];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== VERSION
      || row.rpc_owner !== "noitra_rpc_owner" || Number(row.identity_count) !== 0
      || booleans.some((key) => row[key] !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.server_version,
      migrationCount: Number(row.migration_count), migrationApplied: true, identityCount: 0,
      explicitOperatorReviewRequired: true, routeAuthorityGranted: false })}\n`);
  } finally { if (postConnected) await client.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : "HOSTED_REGISTRY_IDENTITY_REVIEW_PUSH_FAILED";
  process.stderr.write(`${phase}:${message}\n`);
  process.exitCode = 1;
});
