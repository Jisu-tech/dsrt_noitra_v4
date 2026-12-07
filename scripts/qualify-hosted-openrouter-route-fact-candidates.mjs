import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 176;
const BASELINE_VERSION = "20261127000013";
const VERSION = "20261127000014";
const MIGRATION = `supabase/migrations/${VERSION}_openrouter_route_fact_candidates.sql`;
const TABLE = "public.registry_openrouter_route_fact_candidates";
const RECORD_RPC = "private.record_registry_openrouter_route_fact_candidates_v1(uuid,uuid,bigint,jsonb)";
const VALIDATOR_RPC = "private.valid_registry_openrouter_route_fact_candidate_v1(jsonb)";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function splitSqlStatements(source) {
  const statements = [];
  let start = 0;
  let quote = null;
  let dollarTag = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; continue; }
    if (blockComment) { if (char === "*" && next === "/") { blockComment = false; index += 1; } continue; }
    if (dollarTag) {
      if (source.startsWith(dollarTag, index)) { index += dollarTag.length - 1; dollarTag = null; }
      continue;
    }
    if (quote) {
      if (char === quote && next === quote) { index += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "-" && next === "-") { lineComment = true; index += 1; continue; }
    if (char === "/" && next === "*") { blockComment = true; index += 1; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char === "$") {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(source.slice(index));
      if (match) { dollarTag = match[0]; index += dollarTag.length - 1; continue; }
    }
    if (char === ";") {
      const statement = source.slice(start, index).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
  }
  const finalStatement = source.slice(start).trim();
  if (finalStatement) statements.push(finalStatement);
  if (quote || dollarTag || blockComment) fail("MIGRATION_SQL_UNTERMINATED_LITERAL");
  return statements;
}

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || !connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  if (!migration.trim()) fail("MIGRATION_FILE_EMPTY");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-openrouter-route-fact-candidate-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect";
    await client.connect(); connected = true;
    phase = "baseline_check";
    const before = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass($1) is null as table_absent,to_regprocedure($2) is null as record_rpc_absent,
      to_regprocedure($3) is null as validator_absent`, [TABLE, RECORD_RPC, VALIDATOR_RPC]);
    const base = before.rows[0];
    if (base?.db !== "postgres" || base.role !== "postgres"
      || Number(String(base.server_version).split(".", 1)[0]) !== 17
      || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION
      || base.table_absent !== true || base.record_rpc_absent !== true || base.validator_absent !== true) {
      fail("HOSTED_BASELINE_MISMATCH");
    }

    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "migration_rollback_qualification";
    const statements = splitSqlStatements(migration);
    if (statements.length < 10) fail("MIGRATION_STATEMENT_SET_INVALID");
    for (const [index, statement] of statements.entries()) {
      phase = `migration_statement_${index + 1}`;
      await client.query(statement);
    }

    const candidate = {
      schemaVersion: 1, providerKey: "openrouter", sourceManifestId: "11111111-1111-4111-8111-111111111111",
      sourceKey: "openrouter.public-route-facts", sourceScopeDigest: "a".repeat(64),
      parserRevision: "openrouter.route-facts.v1", modelId: "example/model", displayName: "Example model",
      facts: { providerContextLengthTokens: 8192, topProviderContextLengthTokens: null,
        topProviderMaxCompletionTokens: 2048, inputModalities: ["text"], outputModalities: ["text"],
        rawPricingValues: { prompt: "0.000001", completion: "0" }, supportedParameters: ["temperature"],
        endpointPaths: ["/api/v1/chat/completions"], tokenizer: null, topProviderModerated: true },
      evidence: [{ observationId: "22222222-2222-4222-8222-222222222222",
        responseDigest: "b".repeat(64), verifiedUri: "https://openrouter.ai/api/v1/models",
        fetchedAtUtc: "2026-11-27T12:00:00Z" }],
      disposition: "candidate_only_no_route_authority",
    };
    phase = "candidate_validation_acceptance";
    const valid = await client.query("select private.valid_registry_openrouter_route_fact_candidate_v1($1::jsonb) as accepted",
      [JSON.stringify(candidate)]);
    phase = "candidate_validation_extra_key_rejection";
    const extraKey = await client.query("select private.valid_registry_openrouter_route_fact_candidate_v1($1::jsonb) as accepted",
      [JSON.stringify({ ...candidate, routeEligible: true })]);
    phase = "candidate_validation_invalid_price_rejection";
    const invalidPrice = await client.query("select private.valid_registry_openrouter_route_fact_candidate_v1($1::jsonb) as accepted",
      [JSON.stringify({ ...candidate, facts: { ...candidate.facts, rawPricingValues: { prompt: "-1" } } })]);
    if (valid.rows[0]?.accepted !== true || extraKey.rows[0]?.accepted !== false
      || invalidPrice.rows[0]?.accepted !== false) fail("CANDIDATE_VALIDATION_CHECK_FAILED");

    phase = "privilege_check";
    const privileges = await client.query(`select
      (select relrowsecurity from pg_catalog.pg_class where oid=$1::regclass) as rls_enabled,
      exists(select 1 from pg_catalog.pg_policy where polrelid=$1::regclass and polname='registry_openrouter_route_facts_completed_scan_read') as completed_scan_policy,
      has_table_privilege('noitra_rpc_owner',$1,'INSERT') as owner_insert,
      has_table_privilege('noitra_registry_operator',$1,'SELECT') as operator_select,
      not has_table_privilege('noitra_web',$1,'SELECT') as web_select_denied,
      not has_table_privilege('noitra_worker',$1,'SELECT') as worker_select_denied,
      not has_table_privilege('noitra_worker',$1,'INSERT') as worker_insert_denied,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as record_owner,
      has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_execute,
      has_function_privilege('noitra_registry_scanner',$2,'EXECUTE') as scanner_execute,
      not has_function_privilege('noitra_web',$2,'EXECUTE') as web_execute_denied,
      not has_function_privilege('noitra_registry_operator',$2,'EXECUTE') as operator_execute_denied,
      not has_function_privilege('authenticated',$2,'EXECUTE') as auth_execute_denied,
      not has_function_privilege('anon',$2,'EXECUTE') as anon_execute_denied,
      not has_function_privilege('public',$2,'EXECUTE') as public_execute_denied,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($3)) as validator_owner,
      not has_function_privilege('noitra_worker',$3,'EXECUTE') as worker_validator_denied,
      not has_function_privilege('noitra_web',$3,'EXECUTE') as web_validator_denied`, [TABLE, RECORD_RPC, VALIDATOR_RPC]);
    if (Object.values(privileges.rows[0] ?? {}).some((value) => value !== true)) fail("MIGRATION_PRIVILEGE_CHECK_FAILED");

    phase = "rollback_check";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass($1) is null as table_absent,to_regprocedure($2) is null as record_rpc_absent,
      to_regprocedure($3) is null as validator_absent`, [TABLE, RECORD_RPC, VALIDATOR_RPC]);
    const rolledBack = after.rows[0];
    if (Number(rolledBack.migration_count) !== BASELINE_COUNT || rolledBack.latest_version !== BASELINE_VERSION
      || rolledBack.table_absent !== true || rolledBack.record_rpc_absent !== true || rolledBack.validator_absent !== true) {
      fail("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: base.server_version,
      baselineMigrationCount: BASELINE_COUNT, strictCandidateValidation: true, workerAndScannerWriteOnlyThroughFencedRpc: true,
      operatorReadAfterCompletedScanOnly: true, userFacingRolesDenied: true,
      transactionRolledBack: true, migrationCountUnchanged: true })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve the original failure */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z_]{1,32}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  const detail = error instanceof Error && typeof error.message === "string"
    && /^[A-Za-z0-9_ .:'"()/-]{1,180}$/u.test(error.message) ? error.message.replace(/\s+/gu, " ") : undefined;
  const position = error && typeof error === "object" && "position" in error
    && typeof error.position === "string" && /^\d{1,8}$/u.test(error.position) ? error.position : undefined;
  const context = error && typeof error === "object" && "where" in error && typeof error.where === "string"
    && /^[A-Za-z0-9_ .:'"()/-]{1,180}$/u.test(error.where) ? error.where.replace(/\s+/gu, " ") : undefined;
  process.stderr.write(`${phase}:${message ?? code ?? "OPENROUTER_ROUTE_FACT_CANDIDATE_QUALIFICATION_FAILED"}${detail && detail !== message ? `:${detail}` : ""}${position ? `:position=${position}` : ""}${context ? `:context=${context}` : ""}\n`);
  process.exitCode = 1;
});
