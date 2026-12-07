import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261128000005";
const BASELINE_COUNT = 185;
const BASELINE_VERSION = "20261128000004";
const MIGRATION = `supabase/migrations/${VERSION}_owner_authenticated_openrouter_route_fact_review.sql`;
const LIST = "private.get_registry_openrouter_route_facts_for_owner_review_v1(uuid,uuid)";
const REVIEW = "private.review_openrouter_route_facts_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)";
let phase = "target_validation";
let activeMigration = "";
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

function databaseUrl(value) {
  if (!value) fail("DATABASE_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL);
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("DATABASE_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  activeMigration = migration;
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-owner-route-fact-review-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect"; await client.connect(); connected = true;
    phase = "baseline_check";
    const before = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_openrouter_route_fact_reviews') is null as table_missing,
      to_regprocedure($1) is null as list_missing`, [LIST]);
    const base = before.rows[0];
    if (base.role !== "postgres" || Number(String(base.server_version).split(".", 1)[0]) !== 17
      || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION
      || base.table_missing !== true || base.list_missing !== true) fail("HOSTED_BASELINE_MISMATCH");

    phase = "transactional_qualification";
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    const statements = splitSqlStatements(migration);
    for (let index = 0; index < statements.length; index += 1) {
      phase = `migration_statement_${index + 1}`;
      await client.query(statements[index]);
    }

    phase = "owner_projection";
    const owner = await client.query(`select membership.user_id,membership.workspace_id
      from public.memberships membership join public.workspaces workspace on workspace.id=membership.workspace_id
      join auth.users account on account.id=membership.user_id
      where membership.role='owner' and membership.state='active' and workspace.state='active'
        and account.email_confirmed_at is not null order by membership.created_at limit 1`);
    if (owner.rows.length !== 1) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
    const projected = await client.query(`select private.get_registry_openrouter_route_facts_for_owner_review_v1($1::uuid,$2::uuid) as facts`,
      [owner.rows[0].user_id, owner.rows[0].workspace_id]);
    const facts = projected.rows[0]?.facts;
    if (facts?.status !== "available" || facts?.scan?.candidateCount !== facts?.entries?.length
      || facts?.scan?.reviewStatus !== "pending" || facts?.scan?.reviewedAtUtc !== null
      || facts?.routeAuthorityGranted !== false) fail("PENDING_OWNER_PROJECTION_INVALID");

    phase = "invalid_confirmation_rejection";
    await client.query("savepoint invalid_confirmation");
    let rejected = false;
    try {
      await client.query(`select private.review_openrouter_route_facts_for_owner_v1(
        $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::integer,$7::text,$8::text)`,
      [owner.rows[0].user_id, owner.rows[0].workspace_id, facts.scan.syncJobId, facts.scan.scanFence,
        facts.scan.manifestId, facts.scan.candidateCount, facts.scan.candidateSetDigest, "CONFIRM"]);
    } catch { rejected = true; }
    await client.query("rollback to savepoint invalid_confirmation");
    if (!rejected) fail("INVALID_CONFIRMATION_ACCEPTED");

    phase = "review_and_replay";
    const args = [owner.rows[0].user_id, owner.rows[0].workspace_id, facts.scan.syncJobId,
      facts.scan.scanFence, facts.scan.manifestId, facts.scan.candidateCount,
      facts.scan.candidateSetDigest, "I_REVIEWED_ALL_OPENROUTER_ROUTE_FACTS"];
    const first = (await client.query(`select private.review_openrouter_route_facts_for_owner_v1(
      $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::integer,$7::text,$8::text) as receipt`, args)).rows[0]?.receipt;
    const replay = (await client.query(`select private.review_openrouter_route_facts_for_owner_v1(
      $1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::integer,$7::text,$8::text) as receipt`, args)).rows[0]?.receipt;
    if (first?.status !== "reviewed" || replay?.status !== "already_reviewed"
      || first.decisionDigest !== replay.decisionDigest || first.routeAuthorityGranted !== false
      || first.candidateCount !== facts.scan.candidateCount) fail("REVIEW_RECEIPT_INVALID");
    const afterReview = (await client.query(`select private.get_registry_openrouter_route_facts_for_owner_review_v1($1::uuid,$2::uuid) as facts`,
      [owner.rows[0].user_id, owner.rows[0].workspace_id])).rows[0]?.facts;
    if (afterReview.scan.reviewStatus !== "reviewed" || !afterReview.scan.reviewedAtUtc) fail("REVIEW_NOT_REFLECTED");

    phase = "privilege_check";
    const privileges = await client.query(`select
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as list_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as review_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_list,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_review,
      not has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$2,'EXECUTE') as auth_denied,
      not has_function_privilege('anon',$2,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_reviews','SELECT') as web_table_denied,
      not has_table_privilege('noitra_web','public.registry_openrouter_route_fact_reviews','INSERT') as web_insert_denied`, [LIST, REVIEW]);
    if (Object.values(privileges.rows[0] ?? {}).some((value) => value !== true)) fail("PRIVILEGE_POSTCONDITION_FAILED");

    phase = "rollback_check";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select to_regclass('public.registry_openrouter_route_fact_reviews') is null as table_missing,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    if (after.rows[0]?.table_missing !== true || Number(after.rows[0]?.migration_count) !== BASELINE_COUNT
      || after.rows[0]?.latest_version !== BASELINE_VERSION) fail("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: base.server_version,
      candidateCount: facts.scan.candidateCount, pendingOwnerProjection: true, invalidConfirmationRejected: rejected,
      reviewAndIdempotentReplayVerified: true, routeAuthorityGranted: false, leastPrivilegeVerified: true,
      transactionRolledBack: true })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve original error */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  const position = typeof error === "object" && error !== null && "position" in error
    && typeof error.position === "string" && /^\d+$/u.test(error.position) ? Number(error.position) : null;
  const line = position === null ? null : activeMigration.slice(0, Math.max(0, position - 1)).split("\n").length;
  const detail = code === "42501" && error instanceof Error
    ? error.message.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 140) : "";
  process.stderr.write(`${phase}:${message ?? code ?? "OWNER_ROUTE_FACT_REVIEW_QUALIFICATION_FAILED"}${line ? `:line_${line}` : ""}${detail ? `:${detail}` : ""}\n`);
  process.exitCode = 1;
});
