import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(process.env.NOITRA_PG_RESOLVE_FROM ?? import.meta.url);
const { Client } = require("pg");
const PROJECT_REF = "moikmkmowvizespxikas";
const MIGRATION = "20261205000007_byok_route_catalog_private_schema.sql";
const VERSION = MIGRATION.slice(0, 14);
const PRIOR_VERSION = "20261205000006";
const PRIOR_COUNT = 253;
const FUNCTION = "private.list_byok_execution_route_options(uuid,uuid,uuid)";
let stage = "target_validation";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = process.env.SUPABASE_DB_ADMIN_URL;
  if (ref !== PROJECT_REF || confirmation !== PROJECT_REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!databaseUrl) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${ref}.supabase.co`
      || (parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && parsed.port === "5432"))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, databaseUrl };
}

function parseMigrationBody(source) {
  const sql = source.replace(/^\uFEFF/u, "").split(/\r?\n/u)
    .filter((line) => !line.trim().startsWith("--")).join("\n").trim();
  if (!/^begin;[\s\S]*commit;$/iu.test(sql)) throw new Error("MIGRATION_TRANSACTION_INVALID");
  return sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
}

async function readBaseline(client) {
  const result = await client.query(`select current_database() as db,current_user as role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    to_regclass('private.byok_credential_models') is not null as private_models,
    to_regclass('public.byok_credential_models') is null as public_models_absent,
    has_function_privilege('noitra_web','${FUNCTION}','EXECUTE') as web_can_execute,
    not has_function_privilege('authenticated','${FUNCTION}','EXECUTE') as browser_denied,
    pg_catalog.pg_get_functiondef('${FUNCTION}'::regprocedure) as function_definition`);
  const row = result.rows[0];
  const commonValid = row.db === "postgres" && row.role === "postgres"
    && Number(String(row.server_version).split(".", 1)[0]) === 17
    && row.private_models === true && row.public_models_absent === true
    && row.web_can_execute === true && row.browser_denied === true;
  const priorState = Number(row.migration_count) === PRIOR_COUNT && row.latest_version === PRIOR_VERSION
    && row.function_definition.includes("public.byok_credential_models")
    && !row.function_definition.includes("private.byok_credential_models");
  const appliedState = Number(row.migration_count) === PRIOR_COUNT + 1 && row.latest_version === VERSION
    && row.function_definition.includes("private.byok_credential_models")
    && !row.function_definition.includes("public.byok_credential_models");
  if (!commonValid || (!priorState && !appliedState)) {
    const mismatches = [
      row.db !== "postgres" && "database",
      row.role !== "postgres" && "admin_role",
      Number(String(row.server_version).split(".", 1)[0]) !== 17 && "server_version",
      row.private_models !== true && "private_catalog_absent",
      row.public_models_absent !== true && "unexpected_public_catalog",
      row.web_can_execute !== true && "web_execute_grant",
      row.browser_denied !== true && "browser_execute_grant",
      Number(row.migration_count) !== PRIOR_COUNT && Number(row.migration_count) !== PRIOR_COUNT + 1 && "migration_count",
      row.latest_version !== PRIOR_VERSION && row.latest_version !== VERSION && "latest_migration",
      !priorState && !appliedState && "function_or_ledger_state",
    ].filter(Boolean);
    throw new Error(`HOSTED_BYOK_ROUTE_BASELINE_MISMATCH:${mismatches.join("_")}`);
  }
  return appliedState ? "already_applied" : "needs_migration";
}

async function verifyFunction(client) {
  const result = await client.query(`select pg_catalog.pg_get_functiondef('${FUNCTION}'::regprocedure) as definition`);
  const definition = result.rows[0]?.definition;
  if (typeof definition !== "string" || !definition.includes("private.byok_credential_models")
    || definition.includes("public.byok_credential_models")) throw new Error("HOSTED_BYOK_ROUTE_FUNCTION_INVALID");
}

async function executeMigrationTransaction(client, migrationBody, recordMigration) {
  await client.query("begin");
  try {
    await client.query("set local lock_timeout='5s'");
    await client.query("set local statement_timeout='30s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:byok-route-catalog-schema',0))");
    await client.query(migrationBody);
    await client.query("reset role");
    await verifyFunction(client);
    if (recordMigration) {
      await client.query(`insert into supabase_migrations.schema_migrations(version,statements,name)
        values ($1,null,$2)`, [VERSION, MIGRATION.slice(15, -4)]);
      await client.query("commit");
    } else {
      await client.query("rollback");
    }
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

async function verifyPostPush(ref, databaseUrl, ca) {
  const admin = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-byok-route-schema-postcheck" });
  try {
    await admin.connect();
    const state = await admin.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as applied,
      position('private.byok_credential_models' in pg_catalog.pg_get_functiondef('${FUNCTION}'::regprocedure)) > 0 as private_qualifier,
      position('public.byok_credential_models' in pg_catalog.pg_get_functiondef('${FUNCTION}'::regprocedure)) = 0 as no_public_qualifier`, [VERSION]);
    const row = state.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== PRIOR_COUNT + 1 || row.latest_version !== VERSION || row.applied !== true
      || row.private_qualifier !== true || row.no_public_qualifier !== true) throw new Error("HOSTED_BYOK_ROUTE_POSTCONDITION_FAILED");
    return { projectRef: ref, serverVersion: row.server_version, migrationCount: Number(row.migration_count),
      migrationApplied: true, routeRpcDefinitionCorrect: true,
      modelExecutionReleaseGateChanged: false };
  } finally {
    await admin.end().catch(() => {});
  }
}

async function main() {
  stage = "project_preflight";
  const { ref, databaseUrl } = target();
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  stage = "migration_validation";
  const migrationBody = parseMigrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8"));
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-byok-route-schema-migration" });
  try {
    stage = "hosted_connection";
    await client.connect();
    stage = "pre_migration_baseline";
    const initialState = await readBaseline(client);
    if (initialState === "needs_migration") {
      stage = "rollback_only_migration_check";
      await executeMigrationTransaction(client, migrationBody, false);
      stage = "pre_commit_baseline";
      const verifiedState = await readBaseline(client);
      if (verifiedState !== "needs_migration") throw new Error("HOSTED_BYOK_ROUTE_STATE_CHANGED_DURING_PREFLIGHT");
      stage = "hosted_migration_commit";
      await executeMigrationTransaction(client, migrationBody, true);
    }
  } finally { await client.end(); }
  stage = "admin_migration_postcheck";
  process.stdout.write(`${JSON.stringify(await verifyPostPush(ref, databaseUrl, ca))}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_BYOK_ROUTE_SCHEMA_MIGRATION_FAILED";
  const safeMessage = /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message) ? message : "FAILED";
  const safeCode = typeof error?.code === "string" && /^[0-9A-Z_]{2,24}$/u.test(error.code) ? error.code : "UNKNOWN";
  process.stderr.write(`${stage}:${safeMessage}:SQLSTATE_${safeCode}\n`);
  process.exitCode = 1;
});
