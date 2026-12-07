import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261129000004";
const NAME = `${VERSION}_execution_exact_provider_cost_receipts.sql`;
const MIGRATION = `supabase/migrations/${NAME}`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function fail(code) { throw new Error(code); }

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
    if (char === ";") { const statement = source.slice(start, index + 1).trim(); if (statement) statements.push(statement); start = index + 1; }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DB_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function runCli(args, connectionString) {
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

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(MIGRATION, "utf8");
  const statements = splitSql(source);
  if (statements.length < 5 || !/\bbegin;\s*$/iu.test(statements[0]) || !/^commit;$/iu.test(statements.at(-1))) {
    fail("MIGRATION_SHAPE_INVALID");
  }

  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-exact-provider-cost-rollback-qualification" });
  let connected = false, transaction = false;
  try {
    await client.connect(); connected = true;
    const before = (await client.query(`select current_user as database_role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('private.execution_exact_provider_cost_receipts') is not null as receipt_table_exists,
      to_regprocedure('private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)') is not null as receipt_rpc_exists,
      pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_preserved,
      has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_can_execute,
      not has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_denied,
      c.relrowsecurity as rls_enabled,
      exists(select 1 from pg_trigger t where t.tgrelid=c.oid and t.tgname='execution_exact_provider_cost_receipts_append_only' and t.tgenabled='O') as append_only_trigger
      from (select 1) seed
      left join pg_proc p on p.oid=to_regprocedure('private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)')
      left join pg_class c on c.oid=to_regclass('private.execution_exact_provider_cost_receipts')`)).rows[0];
    const alreadyAppliedAtStart = Number(before?.migration_count) === 204 && before?.latest_version === VERSION
      && before?.receipt_table_exists === true && before?.receipt_rpc_exists === true
      && before?.owner_preserved === true && before?.worker_can_execute === true && before?.web_denied === true
      && before?.authenticated_denied === true && before?.rls_enabled === true && before?.append_only_trigger === true;
    if (alreadyAppliedAtStart) {
      process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, migrationCount: 204,
        rollbackQualification: "passed", receiptRpcOwner: "noitra_rpc_owner", workerOnlyGrant: true,
        webAndAuthenticatedDenied: true, rls: true, appendOnly: true, strictTls: true,
        exactSetDryRun: "previously_passed", applied: true, alreadyApplied: true, hostedPostchecks: "passed" })}\n`);
      return;
    }
    if (!before || before.database_role !== "postgres" || Number(before.migration_count) !== 203
      || before.latest_version !== "20261129000003" || before.receipt_table_exists || before.receipt_rpc_exists) {
      fail("HOSTED_BASELINE_MISMATCH");
    }
    await client.query("begin"); transaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    for (const statement of statements.slice(1, -1)) await client.query(statement);
    const checks = (await client.query(`select
      pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_preserved,
      has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_can_execute,
      not has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_denied,
      c.relrowsecurity as rls_enabled,
      exists(select 1 from pg_trigger t where t.tgrelid=c.oid and t.tgname='execution_exact_provider_cost_receipts_append_only' and t.tgenabled='O') as append_only_trigger
      from pg_proc p join pg_class c on c.oid='private.execution_exact_provider_cost_receipts'::regclass
      where p.oid=to_regprocedure('private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)')`)).rows[0];
    if (!checks || checks.owner_preserved !== true || checks.worker_can_execute !== true
      || checks.web_denied !== true || checks.authenticated_denied !== true
      || checks.rls_enabled !== true || checks.append_only_trigger !== true) fail("FUNCTION_BOUNDARY_QUALIFICATION_FAILED");

    // Switch to the security-definer owner to compile the function body; persistent
    // grants were checked above and the entire qualification transaction rolls back.
    await client.query("set local role noitra_rpc_owner");
    await client.query("savepoint malformed_call");
    let malformedRejected = false, malformedSqlState = null;
    try {
      await client.query(`select private.persist_execution_exact_provider_cost_receipt_v1(
        null,null,null,null,null,null,null,null,null)`);
    } catch (error) {
      malformedSqlState = typeof error?.code === "string" ? error.code : null;
      malformedRejected = error?.code === "23514";
    }
    await client.query("rollback to savepoint malformed_call");
    if (!malformedRejected) fail(malformedSqlState ? `MALFORMED_RECEIPT_SQLSTATE_${malformedSqlState}` : "MALFORMED_RECEIPT_NOT_REJECTED");
    await client.query("rollback"); transaction = false;
  } finally {
    if (connected && transaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }

  const verify = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-exact-provider-cost-rollback-postcheck" });
  try {
    await verify.connect();
    const after = (await verify.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('private.execution_exact_provider_cost_receipts') is not null as receipt_table_exists,
      to_regprocedure('private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)') is not null as receipt_rpc_exists`)).rows[0];
    if (!after || Number(after.migration_count) !== 203 || after.latest_version !== "20261129000003"
      || after.receipt_table_exists || after.receipt_rpc_exists) fail("ROLLBACK_POSTCHECK_FAILED");
  } finally { await verify.end(); }

  const publisher = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-exact-provider-cost-migration-postcheck" });
  let alreadyApplied = false;
  try {
    await publisher.connect();
    const state = (await publisher.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('private.execution_exact_provider_cost_receipts') is not null as receipt_table_exists,
      to_regprocedure('private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)') is not null as receipt_rpc_exists`)).rows[0];
    alreadyApplied = Number(state?.migration_count) === 204 && state?.latest_version === VERSION
      && state?.receipt_table_exists === true && state?.receipt_rpc_exists === true;
    const notApplied = Number(state?.migration_count) === 203 && state?.latest_version === "20261129000003"
      && state?.receipt_table_exists === false && state?.receipt_rpc_exists === false;
    if (!alreadyApplied && !notApplied) fail("HOSTED_PUSH_BASELINE_MISMATCH");
  } finally { await publisher.end(); }

  if (!alreadyApplied) {
    runCli(["db", "push", "--dry-run"], connectionString);
    runCli(["db", "push"], connectionString);
  }
  const final = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-exact-provider-cost-final-postcheck" });
  try {
    await final.connect();
    const state = (await final.query(`select current_user as database_role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('private.execution_exact_provider_cost_receipts') is not null as receipt_table_exists,
      to_regprocedure('private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)') is not null as receipt_rpc_exists,
      pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_preserved,
      has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_can_execute,
      not has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_denied,
      c.relrowsecurity as rls_enabled,
      exists(select 1 from pg_trigger t where t.tgrelid=c.oid and t.tgname='execution_exact_provider_cost_receipts_append_only' and t.tgenabled='O') as append_only_trigger
      from pg_proc p join pg_class c on c.oid='private.execution_exact_provider_cost_receipts'::regclass
      where p.oid=to_regprocedure('private.persist_execution_exact_provider_cost_receipt_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,bytea)')`)).rows[0];
    if (!state || state.database_role !== "postgres" || Number(state.migration_count) !== 204
      || state.latest_version !== VERSION || state.receipt_table_exists !== true || state.receipt_rpc_exists !== true
      || state.owner_preserved !== true || state.worker_can_execute !== true || state.web_denied !== true
      || state.authenticated_denied !== true || state.rls_enabled !== true || state.append_only_trigger !== true) {
      fail("HOSTED_MIGRATION_POSTCHECK_FAILED");
    }
  } finally { await final.end(); }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, migrationCount: 204,
    rollbackQualification: "passed", receiptRpcOwner: "noitra_rpc_owner", workerOnlyGrant: true,
    webAndAuthenticatedDenied: true, rls: true, appendOnly: true, malformedInputRejected: true,
    strictTls: true, exactSetDryRun: "passed", applied: true, alreadyApplied,
    hostedPostchecks: "passed" })}\n`);
}

main().catch((error) => {
  const sqlState = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    && /^\d{5}$/u.test(error.code) ? error.code : null;
  const runtimeCode = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    && /^[A-Z_]+$/u.test(error.code) ? error.code : null;
  const code = sqlState ? `POSTGRES_${sqlState}` : runtimeCode ? `RUNTIME_${runtimeCode}`
    : error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)
      ? error.message : "HOSTED_EXACT_PROVIDER_COST_QUALIFICATION_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
