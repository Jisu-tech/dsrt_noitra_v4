import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(process.env.NOITRA_PG_RESOLVE_FROM ?? import.meta.url);
const { Client } = require("pg");
const PROJECT_REF = "moikmkmowvizespxikas";
const MIGRATION = "20261205000008_groq_chat_completions_json_execution_surface.sql";
const VERSION = MIGRATION.slice(0, 14);
const PRIOR_VERSION = "20261205000007";
const PRIOR_COUNT = 254;
const FUNCTIONS = [
  "private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)",
  "private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)",
  "private.list_byok_execution_route_options(uuid,uuid,uuid)",
  "private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)",
  "private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)",
  "private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)",
  "private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)",
];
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

async function readState(client) {
  const row = (await client.query(`select current_database() as database_name,current_user as role_name,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`)).rows[0];
  if (row.database_name !== "postgres" || row.role_name !== "postgres"
    || Number(String(row.server_version).split(".", 1)[0]) !== 17) {
    throw new Error("HOSTED_PROJECT_DATABASE_IDENTITY_MISMATCH");
  }
  const baseline = Number(row.migration_count) === PRIOR_COUNT && row.latest_version === PRIOR_VERSION;
  const applied = Number(row.migration_count) === PRIOR_COUNT + 1 && row.latest_version === VERSION;
  if (!baseline && !applied) throw new Error("HOSTED_GROQ_SURFACE_MIGRATION_BASELINE_MISMATCH");
  return { applied, count: Number(row.migration_count), latest: row.latest_version, serverVersion: row.server_version };
}

async function readOwnerAcl(client) {
  return (await client.query(
    "select p.oid::regprocedure::text as name,pg_catalog.pg_get_userbyid(p.proowner) as owner,p.proacl::text as acl from pg_catalog.pg_proc p where p.oid=any($1::regprocedure[]) order by 1",
    [FUNCTIONS],
  )).rows;
}

async function verifyFunctions(client) {
  const expected = new Map([
    [FUNCTIONS[0], ["groq_chat_completions_json_v1"]],
    [FUNCTIONS[1], ["noitra.groq.chat-completions-json.v1", "groq_chat_completions_json_v1"]],
    [FUNCTIONS[2], ["/openai/v1/chat/completions", "groq_chat_completions_json_v1"]],
    [FUNCTIONS[3], ["groq_chat_completions_json_v1", "noitra.groq.chat-completions-json.v1"]],
    [FUNCTIONS[4], ["groq_chat_completions_json_v1", "noitra.groq.chat-completions-json.v1"]],
    [FUNCTIONS[5], ["groq_chat_completions_json_v1", "noitra.groq.chat-completions-json.v1"]],
    [FUNCTIONS[6], ["groq_chat_completions_json_v1", "noitra.groq.chat-completions-json.v1",
      "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken"]],
  ]);
  for (const name of FUNCTIONS) {
    const definition = (await client.query("select pg_catalog.pg_get_functiondef($1::regprocedure) as definition", [name])).rows[0]?.definition;
    if (typeof definition !== "string" || expected.get(name).some((fragment) => !definition.includes(fragment))) {
      throw new Error("HOSTED_GROQ_SURFACE_FUNCTION_POSTCHECK_FAILED");
    }
  }
}

async function executeMigrationTransaction(client, migrationBody, recordMigration) {
  await client.query("begin");
  try {
    await client.query("set local lock_timeout='5s'");
    await client.query("set local statement_timeout='30s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:groq-json-execution-surface',0))");
    const before = await readOwnerAcl(client);
    await client.query(migrationBody);
    await verifyFunctions(client);
    const after = await readOwnerAcl(client);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("HOSTED_GROQ_SURFACE_OWNER_ACL_CHANGED");
    if (recordMigration) {
      await client.query("insert into supabase_migrations.schema_migrations(version,statements,name) values ($1,null,$2)",
        [VERSION, MIGRATION.slice(15, -4)]);
      await client.query("commit");
    } else {
      await client.query("rollback");
    }
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

async function main() {
  stage = "project_preflight";
  const { ref, databaseUrl } = target();
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const migrationBody = parseMigrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8"));
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-json-surface-migration" });
  try {
    stage = "hosted_connection";
    await client.connect();
    stage = "pre_migration_baseline";
    const state = await readState(client);
    if (state.applied) {
      await verifyFunctions(client);
    } else {
      stage = "rollback_only_migration_check";
      await executeMigrationTransaction(client, migrationBody, false);
      if ((await readState(client)).applied) throw new Error("HOSTED_GROQ_SURFACE_CHANGED_DURING_PREFLIGHT");
      stage = "hosted_migration_commit";
      await executeMigrationTransaction(client, migrationBody, true);
    }
    const final = await readState(client);
    if (!final.applied) throw new Error("HOSTED_GROQ_SURFACE_LEDGER_POSTCHECK_FAILED");
    await verifyFunctions(client);
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: final.serverVersion,
      migrationCount: final.count, migrationApplied: true, functionOwnerAclPreserved: true,
      routeApprovalChanged: false, modelExecutionReleaseGateChanged: false, providerRequestSent: false })}\n`);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_GROQ_SURFACE_MIGRATION_FAILED";
  const safeMessage = /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message) ? message : "FAILED";
  const safeCode = typeof error?.code === "string" && /^[0-9A-Z_]{2,24}$/u.test(error.code) ? error.code : "UNKNOWN";
  process.stderr.write(`${stage}:${safeMessage}:SQLSTATE_${safeCode}\n`);
  process.exitCode = 1;
});
