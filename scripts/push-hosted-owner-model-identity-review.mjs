import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 178;
const BASELINE_VERSION = "20261127000015";
const VERSION = "20261127000016";
const MIGRATION = `${VERSION}_owner_authenticated_model_identity_review.sql`;
const LIST = "private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)";
const REVIEW = "private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function databaseUrl(value, expectedRole) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || pooler)
    || username !== (pooler ? `${expectedRole}.${REF}` : expectedRole) || pooler && url.port !== "5432") {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

async function connect(url, ca, name) {
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: name });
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

async function ownerWorkspace(admin, ca) {
  const { rows: [owner] } = await admin.query(`select membership.user_id,membership.workspace_id
    from public.memberships membership join public.workspaces workspace on workspace.id=membership.workspace_id
    join auth.users account on account.id=membership.user_id
    where membership.role='owner' and membership.state='active' and workspace.state='active'
      and account.email_confirmed_at is not null order by membership.created_at limit 1`);
  if (!owner) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
  return owner;
}

async function verify(adminUrl, webUrl, ca, owner) {
  const admin = await connect(adminUrl, ca, "noitra-owner-model-identity-review-admin-post-push");
  try {
    const { rows: [row] } = await admin.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as list_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as review_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_list,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_review,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_list_denied,
      not has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_review_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') as direct_web_read_denied`,
    [LIST, REVIEW]);
    if (row?.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + 1 || row.latest_version !== VERSION
      || row.list_owner !== true || row.review_owner !== true || row.web_list !== true || row.web_review !== true
      || row.worker_list_denied !== true || row.worker_review_denied !== true || row.authenticated_denied !== true
      || row.anon_denied !== true || row.direct_web_read_denied !== true) fail("HOSTED_POST_PUSH_ADMIN_CHECK_FAILED");
  } finally { await admin.end(); }

  const web = await connect(webUrl, ca, "noitra-owner-model-identity-review-web-post-push");
  try {
    const { rows: [row] } = await web.query(`select current_user as role,
      private.list_registry_model_identity_candidates_for_owner_v1($1::uuid,$2::uuid) as review`,
    [owner.user_id, owner.workspace_id]);
    const review = row?.review;
    if (row?.role !== "noitra_web_login" || review?.schemaVersion !== 1 || review.workspaceId !== owner.workspace_id
      || review.status !== "pending" || review.scan?.candidateCount !== 477 || review.scan?.identityCount !== 477
      || review.entries?.length !== 477 || review.routeAuthorityGranted !== false) fail("HOSTED_POST_PUSH_WEB_CHECK_FAILED");
    return { migrationCount: BASELINE_COUNT + 1, webOwnerProjection: true, candidateCount: review.scan.candidateCount,
      workerAndBrowserDenied: true, directWebTableReadDenied: true, routeAuthorityGranted: false };
  } finally { await web.end(); }
}

async function main() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  if (ref !== REF || confirmation !== REF || !process.env.NOITRA_DB_SSL_CA_FILE) fail("PROJECT_OR_CA_CONFIRMATION_REQUIRED");
  const adminUrl = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL, "postgres");
  const webUrl = databaseUrl(process.env.WEB_DATABASE_URL, "noitra_web_login");
  const ca = await readFile(process.env.NOITRA_DB_SSL_CA_FILE, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  phase = "baseline_check";
  const admin = await connect(adminUrl, ca, "noitra-owner-model-identity-review-pre-push");
  let baseline;
  let owner;
  try {
    const result = await admin.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as list_present,to_regprocedure($2) is not null as review_present`, [LIST, REVIEW]);
    baseline = result.rows[0];
    if (baseline?.role !== "postgres" || Number(String(baseline.server_version).split(".", 1)[0]) !== 17) fail("HOSTED_TARGET_MISMATCH");
    owner = await ownerWorkspace(admin, ca);
  } finally { await admin.end(); }
  if (Number(baseline.migration_count) === BASELINE_COUNT + 1 && baseline.latest_version === VERSION
    && baseline.list_present === true && baseline.review_present === true) {
    phase = "post_push_check";
    const verified = await verify(adminUrl, webUrl, ca, owner);
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, alreadyApplied: true, ...verified })}\n`);
    return;
  }
  if (Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest_version !== BASELINE_VERSION
    || baseline.list_present !== false || baseline.review_present !== false) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
  phase = "cli_load_check"; await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  phase = "migration_dry_run"; runCli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply"; runCli(["db", "push"], adminUrl);
  phase = "post_push_check";
  const verified = await verify(adminUrl, webUrl, ca, owner);
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, exactMigrationOnly: true, ...verified })}\n`);
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[A-Za-z0-9_]{1,32}$/u.test(error.code) ? error.code.toUpperCase() : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "OWNER_MODEL_IDENTITY_REVIEW_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
