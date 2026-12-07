import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261128000005";
const BASELINE_COUNT = 185;
const BASELINE_VERSION = "20261128000004";
const MIGRATION = `${VERSION}_owner_authenticated_openrouter_route_fact_review.sql`;
const LIST = "private.get_registry_openrouter_route_facts_for_owner_review_v1(uuid,uuid)";
const REVIEW = "private.review_openrouter_route_facts_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

function splitSqlStatements(source) {
  const statements = [];
  let start = 0; let index = 0; let quote = ""; let dollar = "";
  let lineComment = false; let blockDepth = 0;
  while (index < source.length) {
    const char = source[index]; const next = source[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; index += 1; continue; }
    if (blockDepth > 0) {
      if (char === "/" && next === "*") { blockDepth += 1; index += 2; continue; }
      if (char === "*" && next === "/") { blockDepth -= 1; index += 2; continue; }
      index += 1; continue;
    }
    if (dollar) { if (source.startsWith(dollar, index)) { index += dollar.length; dollar = ""; } else index += 1; continue; }
    if (quote) {
      if (char === quote && next === quote) { index += 2; continue; }
      if (char === quote) quote = "";
      index += 1; continue;
    }
    if (char === "-" && next === "-") { lineComment = true; index += 2; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; index += 2; continue; }
    if (char === "'" || char === '"') { quote = char; index += 1; continue; }
    if (char === "$") {
      const tag = source.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollar = tag; index += tag.length; continue; }
    }
    if (char === ";") {
      const statement = source.slice(start, index).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

function databaseUrl(value, role) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  const url = new URL(value);
  const user = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && user === `${role}.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

async function connect(connectionString, ca, applicationName) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: applicationName });
  await client.connect();
  return client;
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const adminUrl = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL, "postgres");
  const webUrl = databaseUrl(process.env.WEB_DATABASE_URL, "noitra_web_login");
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("DATABASE_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(`supabase/migrations/${MIGRATION}`, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");

  phase = "baseline_check";
  const admin = await connect(adminUrl, ca, "noitra-owner-route-fact-review-migration");
  let transactionOpen = false;
  let owner;
  try {
    const baseline = await admin.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_openrouter_route_fact_reviews') is not null as table_present,
      to_regprocedure($1) is not null as review_present,to_regprocedure($2) is null as projection_missing`, [REVIEW, LIST]);
    const current = baseline.rows[0];
    const alreadyApplied = Number(current.migration_count) === BASELINE_COUNT + 1 && current.latest_version === VERSION
      && current.table_present === true && current.review_present === true && current.projection_missing === false;
    const baselineValid = Number(current.migration_count) === BASELINE_COUNT && current.latest_version === BASELINE_VERSION
      && current.table_present === false && current.review_present === false && current.projection_missing === true;
    if (current.role !== "postgres" || Number(String(current.server_version).split(".", 1)[0]) !== 17
      || (!alreadyApplied && !baselineValid)) fail("HOSTED_BASELINE_MISMATCH");

    if (!alreadyApplied) {
    phase = "atomic_migration_apply";
    await admin.query("begin"); transactionOpen = true;
    await admin.query("set transaction isolation level serializable");
    await admin.query("set local lock_timeout='5s'; set local statement_timeout='45s'; set local idle_in_transaction_session_timeout='60s'");
    await admin.query("lock table supabase_migrations.schema_migrations in exclusive mode");
    const locked = await admin.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    if (Number(locked.rows[0]?.migration_count) !== BASELINE_COUNT || locked.rows[0]?.latest_version !== BASELINE_VERSION) {
      fail("HOSTED_BASELINE_CHANGED_BEFORE_APPLY");
    }
    const statements = splitSqlStatements(migration);
    for (let index = 0; index < statements.length; index += 1) {
      phase = `migration_statement_${index + 1}`;
      await admin.query(statements[index]);
    }
    phase = "migration_ledger_write";
    await admin.query(`insert into supabase_migrations.schema_migrations(version,statements,name)
      values($1::text,null,$2::text)`, [VERSION, MIGRATION.replace(/^\d{14}_|\.sql$/gu, "")]);
    const post = await admin.query(`select
      to_regclass('public.registry_openrouter_route_fact_reviews') is not null as table_present,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_openrouter_route_fact_reviews'::regclass) as rls_enabled,
      to_regprocedure($1) is not null as list_present,to_regprocedure($2) is not null as review_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as review_owner,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_review,
      not has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$2,'EXECUTE') as auth_denied,
      not has_function_privilege('anon',$2,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_reviews','SELECT') as web_table_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_reviews','INSERT') as web_insert_denied,
      (select count(*)::integer from public.registry_openrouter_route_fact_reviews) as review_rows`, [LIST, REVIEW]);
    const row = post.rows[0];
    if (row.table_present !== true || row.rls_enabled !== true || row.list_present !== true || row.review_present !== true
      || row.review_owner !== "noitra_rpc_owner" || row.web_review !== true || row.worker_denied !== true
      || row.auth_denied !== true || row.anon_denied !== true || row.web_table_denied !== true
      || row.web_insert_denied !== true || Number(row.review_rows) !== 0) fail("MIGRATION_PRIVILEGE_POSTCHECK_FAILED");
    await admin.query("commit"); transactionOpen = false;
    }
    phase = "post_apply_verification";
    const verified = await admin.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_openrouter_route_fact_reviews') is not null as table_present,
      (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_openrouter_route_fact_reviews'::regclass) as rls_enabled,
      to_regprocedure($1) is not null as projection_present,to_regprocedure($2) is not null as review_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as review_owner,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_review,
      not has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$2,'EXECUTE') as auth_denied,
      not has_function_privilege('anon',$2,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_reviews','SELECT') as web_table_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_reviews','INSERT') as web_insert_denied,
      (select count(*)::integer from public.registry_openrouter_route_fact_reviews) as review_rows`, [LIST, REVIEW]);
    const verifiedRow = verified.rows[0];
    if (Number(verifiedRow?.migration_count) !== BASELINE_COUNT + 1 || verifiedRow?.latest_version !== VERSION
      || verifiedRow.table_present !== true || verifiedRow.rls_enabled !== true || verifiedRow.projection_present !== true
      || verifiedRow.review_present !== true || verifiedRow.review_owner !== "noitra_rpc_owner"
      || verifiedRow.web_review !== true || verifiedRow.worker_denied !== true || verifiedRow.auth_denied !== true
      || verifiedRow.anon_denied !== true || verifiedRow.web_table_denied !== true || verifiedRow.web_insert_denied !== true
      || Number(verifiedRow.review_rows) !== 0) fail("MIGRATION_PRIVILEGE_POSTCHECK_FAILED");
    const confirmedOwner = await admin.query(`select membership.user_id,membership.workspace_id
      from public.memberships membership join public.workspaces workspace on workspace.id=membership.workspace_id
      join auth.users account on account.id=membership.user_id
      where membership.role='owner' and membership.state='active' and workspace.state='active'
        and account.email_confirmed_at is not null order by membership.created_at limit 1`);
    if (confirmedOwner.rows.length !== 1) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
    owner = confirmedOwner.rows[0];
  } catch (error) {
    if (transactionOpen) { try { await admin.query("rollback"); } catch { /* preserve original error */ } }
    throw error;
  } finally { await admin.end(); }

  phase = "hosted_readback";
  const web = await connect(webUrl, ca, "noitra-owner-route-fact-review-restricted-readback");
  try {
    const read = await web.query(`select current_user as role,
      private.get_registry_openrouter_route_facts_for_owner_review_v1($1::uuid,$2::uuid) as facts`,
    [owner.user_id, owner.workspace_id]);
    const role = String(read.rows[0]?.role);
    const facts = read.rows[0]?.facts;
    if (!["noitra_web_login", `noitra_web_login.${REF}`].includes(role) || facts?.status !== "available"
      || facts?.scan?.candidateCount !== facts?.entries?.length || facts?.scan?.reviewStatus !== "pending"
      || facts?.scan?.reviewedAtUtc !== null || facts?.routeAuthorityGranted !== false) fail("RESTRICTED_READBACK_INVALID");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: VERSION, strictTls: true,
      restrictedWebReadback: true, candidateCount: facts.scan.candidateCount,
      reviewState: facts.scan.reviewStatus, routeAuthorityGranted: false })}\n`);
  } finally { await web.end(); }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "OWNER_ROUTE_FACT_REVIEW_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
