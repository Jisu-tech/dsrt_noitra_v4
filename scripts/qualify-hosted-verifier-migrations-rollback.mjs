import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const EXPECTED_PROJECT_REF = "moikmkmowvizespxikas";
const EXPECTED_LEDGER_VERSION = "20261202000002";
const EXPECTED_LEDGER_COUNT = 234;
let currentStage = "target-validation";
const MIGRATIONS = [
  "20261203000003_byok_empty_verified_catalog.sql",
  "20261203000004_verifier_policy_read_authority.sql",
  "20261203000005_verifier_evaluation_source_read.sql",
  "20261203000006_verifier_candidate_material_source.sql",
  "20261203000007_evaluation_verifier_job_leases.sql",
  "20261203000008_verifier_revision_bindings_read.sql",
  "20261203000009_planning_evaluation_profile_source.sql",
  "20261204000001_evaluation_verifier_bootstrap_seed.sql",
  "20261204000002_evaluation_verifier_bootstrap_outbox.sql",
  "20261204000003_evaluation_verifier_job_retry_policy.sql",
  "20261204000004_evaluation_verifier_job_operator_recovery.sql",
];

function validateTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expected = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== EXPECTED_PROJECT_REF || expected !== EXPECTED_PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (typeof databaseUrl !== "string" || !databaseUrl) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (typeof caFile !== "string" || !caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:")
    || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${ref}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, databaseUrl, caFile };
}

function migrationBody(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;") {
    throw new Error(`MIGRATION_BOUNDARY_INVALID:${name}`);
  }
  if (lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error(`MIGRATION_NESTED_BOUNDARY:${name}`);
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

function splitSqlStatements(source) {
  const statements = [];
  let start = 0;
  let i = 0;
  let singleQuoted = false;
  let doubleQuoted = false;
  let lineComment = false;
  let blockDepth = 0;
  let dollarTag = null;
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (lineComment) { if (char === "\n") lineComment = false; i += 1; continue; }
    if (blockDepth > 0) {
      if (char === "/" && next === "*") { blockDepth += 1; i += 2; continue; }
      if (char === "*" && next === "/") { blockDepth -= 1; i += 2; continue; }
      i += 1; continue;
    }
    if (dollarTag) {
      if (source.startsWith(dollarTag, i)) { i += dollarTag.length; dollarTag = null; }
      else i += 1;
      continue;
    }
    if (singleQuoted) {
      if (char === "'" && next === "'") { i += 2; continue; }
      if (char === "'") singleQuoted = false;
      i += 1; continue;
    }
    if (doubleQuoted) {
      if (char === '"' && next === '"') { i += 2; continue; }
      if (char === '"') doubleQuoted = false;
      i += 1; continue;
    }
    if (char === "-" && next === "-") { lineComment = true; i += 2; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; i += 2; continue; }
    if (char === "'") { singleQuoted = true; i += 1; continue; }
    if (char === '"') { doubleQuoted = true; i += 1; continue; }
    if (char === "$") {
      const tag = source.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollarTag = tag; i += tag.length; continue; }
    }
    if (char === ";") {
      if (source.slice(start, i).trim()) statements.push({ text: source.slice(start, i + 1), start });
      start = i + 1;
    }
    i += 1;
  }
  if (source.slice(start).trim()) statements.push({ text: source.slice(start), start });
  return statements;
}

const BASELINE_FUNCTIONS = [
  "private.create_verified_byok_vault_credential(uuid,uuid,text,text,jsonb,jsonb,boolean)",
  "private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)",
  "private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])",
];

async function functionBodies(client) {
  const result = await client.query(
    "select p.oid::regprocedure::text as signature, pg_catalog.pg_get_functiondef(p.oid) as definition "
      + "from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace "
      + "where p.oid = any($1::regprocedure[])", [BASELINE_FUNCTIONS],
  );
  if (result.rows.length !== BASELINE_FUNCTIONS.length) throw new Error("BASELINE_FUNCTION_INVENTORY_MISMATCH");
  return new Map(result.rows.map((row) => [row.signature, createHash("sha256").update(row.definition).digest("hex")]));
}

async function main() {
  const { ref, databaseUrl, caFile } = validateTarget();
  const ca = await readFile(caFile, "utf8");
  const client = new Client({ connectionString: databaseUrl,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra:hosted-verifier-migration-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  currentStage = "connect";
  try {
    await client.connect();
    connected = true;
    currentStage = "baseline";
    const before = await client.query(`
      select current_database() as database_name, session_user::text as session_user,
        current_user::text as current_user, current_setting('server_version') as server_version,
        (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
        (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration`);
    const baseline = before.rows[0];
    if (baseline.database_name !== "postgres" || baseline.session_user !== "postgres" || baseline.current_user !== "postgres"
      || Number(baseline.server_version.split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== EXPECTED_LEDGER_COUNT || baseline.latest_migration !== EXPECTED_LEDGER_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    const baselineFunctionDigests = await functionBodies(client);

    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout = '5s'; set local statement_timeout = '150s'; "
      + "set local idle_in_transaction_session_timeout = '180s'");
    await client.query("select pg_catalog.pg_advisory_xact_lock(hashtextextended('noitra:hosted:verifier-migrations:235-245',0))");

    for (const name of MIGRATIONS) {
      currentStage = `migration:${name}`;
      const role = await client.query("select session_user::text as session_user,current_user::text as current_user");
      if (role.rows[0]?.session_user !== "postgres" || role.rows[0]?.current_user !== "postgres") {
        throw new Error(`HOSTED_QUALIFICATION_ROLE_DRIFT:${name}`);
      }
      const source = await readFile(resolve("supabase/migrations", name), "utf8");
      const body = migrationBody(source, name);
      for (const statement of splitSqlStatements(body)) {
        try { await client.query(statement.text); }
        catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error
            && typeof error.code === "string" ? error.code : "UNKNOWN";
          const message = typeof error === "object" && error !== null && "message" in error
            && typeof error.message === "string" ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 120).trim() : "";
          const position = typeof error === "object" && error !== null && "position" in error
            && typeof error.position === "string" ? Number(error.position) : 0;
          const sourceLine = body.slice(0, statement.start + Math.max(0, position - 1)).split("\n").length;
          const statementType = statement.text.trim().split(/\s+/u).slice(0, 5).join(" ")
            .replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 80).trim();
          throw new Error(`MIGRATION_SQL_FAILED:${name}:line_${sourceLine}:position_${position}:${statementType}:${code}:${message}`);
        }
      }
      await client.query("reset role");
      process.stdout.write(`qualified-in-transaction ${name}\n`);
    }

    currentStage = "migration-postconditions";
    const postconditions = await client.query(`
      select
        to_regclass('private.evaluation_verifier_jobs') is not null as verifier_jobs_present,
        to_regclass('private.evaluation_verifier_bootstrap_jobs') is not null as bootstrap_jobs_present,
        to_regclass('private.evaluation_verifier_job_recovery_events') is not null as recovery_events_present,
        to_regprocedure('private.defer_evaluation_verifier_job_v1(uuid,bigint,text)') is not null as verifier_defer_present,
        to_regprocedure('private.bootstrap_evaluation_verifier_job_with_outbox_v1(uuid,bigint,uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)') is not null as bootstrap_atomic_present,
        to_regprocedure('private.recover_evaluation_verifier_job_v1(uuid,text,text,text)') is not null as verifier_recovery_present,
        to_regprocedure('private.recover_evaluation_verifier_bootstrap_job_v1(uuid,text,text,text)') is not null as bootstrap_recovery_present,
        to_regprocedure('private.list_evaluation_verifier_recovery_candidates_v1(text,integer)') is not null as recovery_queue_present,
        (select relrowsecurity from pg_catalog.pg_class where oid='private.evaluation_verifier_job_recovery_events'::regclass) as recovery_rls_enabled,
        has_function_privilege('noitra_worker_login','private.request_evaluation_verifier_job_v1(uuid,uuid,uuid)','execute') as worker_enqueue_allowed,
        has_function_privilege('noitra_verifier','private.claim_evaluation_verifier_job_v1(integer)','execute') as verifier_claim_allowed,
        has_function_privilege('noitra_registry_operator_login','private.recover_evaluation_verifier_job_v1(uuid,text,text,text)','execute') as operator_recovery_allowed,
        not has_function_privilege('noitra_web_login','private.recover_evaluation_verifier_job_v1(uuid,text,text,text)','execute') as web_recovery_denied,
        not has_table_privilege('noitra_web_login','private.evaluation_verifier_jobs','select') as web_table_read_denied,
        not has_table_privilege('noitra_worker_login','private.evaluation_verifier_job_recovery_events','select') as worker_recovery_event_read_denied,
        (select pg_catalog.pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_catalog.pg_proc where oid='private.recover_evaluation_verifier_job_v1(uuid,text,text,text)'::regprocedure) as recovery_rpc_owner_valid,
        (select count(*)=0 from private.evaluation_verifier_jobs where state in ('queued','leased')) as verifier_queue_empty,
        (select count(*)=0 from private.evaluation_verifier_bootstrap_jobs where state in ('queued','leased')) as bootstrap_queue_empty
    `);
    if (Object.values(postconditions.rows[0]).some((value) => value !== true)) {
      const failed = Object.entries(postconditions.rows[0]).filter(([, value]) => value !== true).map(([key]) => key);
      throw new Error(`MIGRATION_POSTCONDITION_FAILED:${failed.join("_")}`);
    }

    currentStage = "rollback";
    await client.query("rollback");
    transactionOpen = false;
    currentStage = "rollback-postconditions";
    const after = await client.query(`
      select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
        (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
        to_regclass('private.evaluation_verifier_jobs') is null as verifier_jobs_absent,
        to_regclass('private.evaluation_verifier_bootstrap_jobs') is null as bootstrap_jobs_absent,
        to_regclass('private.evaluation_verifier_job_recovery_events') is null as recovery_events_absent`);
    const final = after.rows[0];
    const afterFunctionDigests = await functionBodies(client);
    if (Number(final.migration_count) !== EXPECTED_LEDGER_COUNT || final.latest_migration !== EXPECTED_LEDGER_VERSION
      || final.verifier_jobs_absent !== true || final.bootstrap_jobs_absent !== true || final.recovery_events_absent !== true
      || [...baselineFunctionDigests].some(([signature, digest]) => afterFunctionDigests.get(signature) !== digest)) {
      throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: baseline.server_version,
      qualifiedMigrations: MIGRATIONS.length, transaction: "rolled_back", ledgerCountAfter: final.migration_count,
      latestMigrationAfter: final.latest_migration, providerDispatchEnabled: false })}\n`);
  } finally {
    if (transactionOpen) {
      try { await client.query("rollback"); } catch { /* Preserve the original qualification failure. */ }
    }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const raw = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  const reason = (raw.split(/\r?\n/u, 1)[0] ?? "QUALIFICATION_FAILED")
    .replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 180);
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : "NONE";
  process.stderr.write(`QUALIFICATION_FAILED stage=${currentStage} sqlstate=${code} reason=${reason}\n`);
  process.exitCode = 1;
});
