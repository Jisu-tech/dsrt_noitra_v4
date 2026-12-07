import { readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261129000003";
const NAME = `${VERSION}_execution_usd_tick_observations.sql`;
const MIGRATION = `supabase/migrations/${NAME}`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";

function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (!caFile) fail("DATABASE_CA_FILE_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return { connectionString, caFile };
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
    if (char === ";") { const statement = source.slice(start, index + 1).trim(); if (statement) statements.push(statement); start = index + 1; }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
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

async function databaseState(connectionString, ca, expectedApplied = null) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-usd-tick-migration-qualification" });
  try {
    await client.connect();
    const row = (await client.query(`select current_user as database_role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      pg_get_userbyid(p.proowner) as validator_owner,
      position('usd_tick' in pg_get_functiondef(p.oid)) > 0 as validator_accepts_ticks
      from pg_proc p where p.oid=to_regprocedure('private.valid_execution_provider_observation_metadata_v1(jsonb)')`)).rows[0];
    const applied = Number(row?.migration_count) === 203 && row?.latest_version === VERSION
      && row?.validator_accepts_ticks === true;
    const baseline = Number(row?.migration_count) === 202 && row?.latest_version === "20261129000002"
      && row?.validator_accepts_ticks === false;
    if (!row || row.database_role !== "postgres" || row.validator_owner !== "noitra_rpc_owner"
      || (!applied && !baseline) || (expectedApplied !== null && applied !== expectedApplied)) {
      fail(expectedApplied === true ? "HOSTED_POSTCHECK_MISMATCH" : "HOSTED_BASELINE_MISMATCH");
    }
    return { ...row, applied };
  } finally { await client.end(); }
}

async function qualify(connectionString, ca, statements) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-usd-tick-migration-rollback-qualification" });
  let connected = false, transaction = false;
  try {
    await client.connect(); connected = true;
    await client.query("begin"); transaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    for (const statement of statements.slice(1, -1)) await client.query(statement);
    const sample = {
      schemaVersion: 1, attemptId: "11111111-1111-4111-8111-111111111111", sequence: 1,
      observedAtUtc: "2026-11-29T00:00:00Z", digest: "a".repeat(64),
      frame: { kind: "usage", aggregation: "final", categories: [{ observationKey: "xai_cost_ticks",
        providerCategory: "cost_in_usd_ticks", canonicalCategory: "provider_cost_usd_ticks", unit: "usd_tick",
        scope: "request", amount: "25760000", sequence: 1 }] },
    };
    const checks = (await client.query(`select
      private.valid_execution_provider_observation_metadata_v1($1::jsonb) as tick_accepted,
      private.valid_execution_provider_observation_metadata_v1(jsonb_set($1::jsonb,'{frame,categories,0,unit}','"usd_nanotick"'::jsonb)) as unknown_unit_rejected,
      pg_get_userbyid(p.proowner)='noitra_rpc_owner' as owner_preserved
      from pg_proc p where p.oid=to_regprocedure('private.valid_execution_provider_observation_metadata_v1(jsonb)')`, [JSON.stringify(sample)])).rows[0];
    if (checks.tick_accepted !== true || checks.unknown_unit_rejected !== false || checks.owner_preserved !== true) {
      fail("FUNCTION_QUALIFICATION_FAILED");
    }
    await client.query("rollback"); transaction = false;
  } finally {
    if (connected && transaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }
  await databaseState(connectionString, ca);
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(MIGRATION, "utf8");
  const statements = splitSql(source);
  if (statements.length !== 4 || !/\bbegin;\s*$/iu.test(statements[0]) || !/^commit;$/iu.test(statements.at(-1))) {
    fail("MIGRATION_SHAPE_INVALID");
  }
  await mkdir(CACHE, { recursive: true });
  const before = await databaseState(connectionString, ca);
  if (before.applied) {
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, migrationCount: 203,
      latestVersion: VERSION, rollbackQualification: "previously_passed", tickObservation: "accepted",
      unknownUnit: "rejected", strictTls: true, applied: true, alreadyApplied: true })}\n`);
    return;
  }
  await qualify(connectionString, ca, statements);
  cli(["db", "push", "--dry-run"], connectionString);
  await databaseState(connectionString, ca, false);
  cli(["db", "push"], connectionString);
  const after = await databaseState(connectionString, ca, true);
  if (Number(after.migration_count) !== 203 || after.latest_version !== VERSION || after.validator_accepts_ticks !== true) {
    fail("HOSTED_MIGRATION_POSTCHECK_FAILED");
  }
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, migrationCount: 203,
    latestVersion: VERSION, rollbackQualification: "passed", tickObservation: "accepted",
    unknownUnit: "rejected", strictTls: true, applied: true })}\n`);
}

main().catch((error) => {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)
    ? error.message : "HOSTED_USD_TICK_MIGRATION_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
