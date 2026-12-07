import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261129000001";
const MIGRATION = `supabase/migrations/${VERSION}_worker_presence_readiness.sql`;

function requireTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  if (!urlText) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if (!(["postgres:", "postgresql:"].includes(url.protocol) && url.pathname === "/postgres"
    && (url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432")))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}

function splitSql(source) {
  const statements = [];
  let start = 0, index = 0, quote = "", dollar = "", lineComment = false, blockDepth = 0;
  while (index < source.length) {
    const char = source[index], next = source[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; index += 1; continue; }
    if (blockDepth) {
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
    if (char === ";") { const sql = source.slice(start, index + 1).trim(); if (sql) statements.push(sql); start = index + 1; }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

async function main() {
  const { urlText, caFile } = requireTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const migration = await readFile(MIGRATION, "utf8");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-worker-presence-rollback-qualification" });
  let connected = false, transaction = false, phase = "connect";
  try {
    await client.connect(); connected = true;
    phase = "baseline";
    const before = await client.query(`select current_user as role, current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regclass('private.worker_presence') is null as table_absent`);
    const baseline = before.rows[0];
    if (baseline.role !== "postgres" || Number(String(baseline.version).split(".", 1)[0]) !== 17
      || Number(baseline.migration_count) !== 200 || baseline.latest !== "20261128000019"
      || baseline.table_absent !== true) throw new Error("HOSTED_BASELINE_MISMATCH");

    phase = "apply_in_rollback_transaction";
    await client.query("begin"); transaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    const statements = splitSql(migration).slice(1, -1);
    for (let index = 0; index < statements.length; index += 1) {
      try { await client.query(statements[index]); }
      catch (error) {
        const databaseCode = error && typeof error === "object" && "code" in error
          && typeof error.code === "string" ? error.code : "UNKNOWN";
        const safeMessage = error && typeof error === "object" && "message" in error
          && typeof error.message === "string"
          ? error.message.replace(/[^A-Za-z0-9_ .:'"-]/gu, " ").slice(0, 140).trim() : "";
        throw new Error(`MIGRATION_STATEMENT_${index + 1}_${databaseCode}_${safeMessage}`);
      }
    }

    phase = "function_and_privilege_postconditions";
    const checks = await client.query(`select
      to_regclass('private.worker_presence') is not null as table_exists,
      has_function_privilege('noitra_worker','private.heartbeat_worker_presence_v1(uuid)','EXECUTE') as worker_heartbeat,
      has_function_privilege('noitra_worker','private.release_worker_presence_v1(uuid)','EXECUTE') as worker_release,
      has_function_privilege('noitra_web','private.read_worker_availability_v1()','EXECUTE') as web_read,
      not has_function_privilege('authenticated','private.read_worker_availability_v1()','EXECUTE') as auth_denied,
      not has_function_privilege('anon','private.read_worker_availability_v1()','EXECUTE') as anon_denied,
      not has_function_privilege('noitra_worker','private.read_worker_availability_v1()','EXECUTE') as worker_read_denied,
      not has_table_privilege('noitra_web','private.worker_presence','SELECT') as web_table_denied,
      not has_table_privilege('noitra_worker','private.worker_presence','SELECT') as worker_table_denied,
      (select count(*)=3 and bool_and(pg_get_userbyid(p.proowner)='noitra_rpc_owner' and p.prosecdef)
        from pg_proc p where p.oid in (
          to_regprocedure('private.heartbeat_worker_presence_v1(uuid)'),
          to_regprocedure('private.release_worker_presence_v1(uuid)'),
          to_regprocedure('private.read_worker_availability_v1()'))) as all_functions_owned_and_definer,
      position('45 seconds' in pg_get_functiondef('private.read_worker_availability_v1()'::regprocedure)) > 0 as bounded_liveness_window`);
    if (Object.values(checks.rows[0] ?? {}).some((value) => value !== true)) throw new Error("PRIVILEGE_POSTCONDITION_FAILED");

    phase = "rollback";
    await client.query("rollback"); transaction = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regclass('private.worker_presence') is null as table_absent`);
    if (Number(after.rows[0]?.migration_count) !== 200 || after.rows[0]?.latest !== "20261128000019"
      || after.rows[0]?.table_absent !== true) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: baseline.version,
      qualifiedMigration: VERSION, transaction: "rolled_back", ledgerCountAfter: after.rows[0].migration_count,
      latestMigrationAfter: after.rows[0].latest, checks: "schema-ownership-grants-expiry-window-rollback-passed",
      behavioralCheck: "deferred-to-restricted-login-runtime-check" })}\n`);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
    const message = error instanceof Error
      && (/^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
        || /^MIGRATION_STATEMENT_[0-9]+_[A-Z0-9]{5}_[A-Za-z0-9_ .:'"-]{0,140}$/u.test(error.message))
      ? error.message : "QUALIFICATION_FAILED";
    const cause = error && typeof error === "object" && "cause" in error ? error.cause : undefined;
    const causeCode = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
      && ["EACCES", "EPERM", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET",
        "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(cause.code) ? cause.code : undefined;
    const aggregateCauseCodes = error instanceof AggregateError ? error.errors.map((entry) => {
      const nested = entry && typeof entry === "object" && "code" in entry ? entry.code : undefined;
      return typeof nested === "string" && ["EACCES", "EPERM", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED",
        "ETIMEDOUT", "ECONNRESET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(nested)
        ? nested : "OTHER";
    }).slice(0, 4) : undefined;
    const errorType = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name)
      ? error.name : "UnknownError";
    process.stderr.write(`${JSON.stringify({ phase, message, errorType,
      ...(code ? { databaseCode: code } : {}), ...(causeCode ? { causeCode } : {}),
      ...(aggregateCauseCodes ? { aggregateCauseCodes } : {}) })}\n`);
    process.exitCode = 1;
  } finally {
    if (transaction) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end();
  }
}

await main();
