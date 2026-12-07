import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 177;
const BASELINE_VERSION = "20261127000014";
const VERSION = "20261127000015";
const MIGRATION = `supabase/migrations/${VERSION}_openrouter_raw_pricing_candidate_values.sql`;
const VALIDATOR = "private.valid_registry_openrouter_route_fact_candidate_v1(jsonb)";
let phase = "target_validation";
function fail(code) { throw new Error(code); }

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
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432")))
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { connectionString, caFile };
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(MIGRATION, "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-openrouter-raw-pricing-rollback-qualification" });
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
      to_regprocedure($1) is not null as validator_present`, [VALIDATOR]);
    const base = before.rows[0];
    if (base?.db !== "postgres" || base.role !== "postgres" || Number(String(base.server_version).split(".", 1)[0]) !== 17
      || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION || base.validator_present !== true) {
      fail("HOSTED_BASELINE_MISMATCH");
    }
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    phase = "migration_rollback_qualification";
    await client.query(migration);

    const candidate = {
      schemaVersion: 1, providerKey: "openrouter", sourceManifestId: "11111111-1111-4111-8111-111111111111",
      sourceKey: "openrouter.public-route-facts", sourceScopeDigest: "a".repeat(64),
      parserRevision: "openrouter.route-facts.v1", modelId: "example/model", displayName: "Example model",
      facts: { providerContextLengthTokens: 8192, topProviderContextLengthTokens: null,
        topProviderMaxCompletionTokens: 2048, inputModalities: ["text"], outputModalities: ["text"],
        rawPricingValues: { input_audio: [{ unit: "second", rate: "0.000001" }], output_audio: { standard: "0.000002" } },
        supportedParameters: ["temperature"], endpointPaths: ["/api/v1/chat/completions"],
        tokenizer: null, topProviderModerated: true },
      evidence: [{ observationId: "22222222-2222-4222-8222-222222222222", responseDigest: "b".repeat(64),
        verifiedUri: "https://openrouter.ai/api/v1/models", fetchedAtUtc: "2026-11-27T12:00:00Z" }],
      disposition: "candidate_only_no_route_authority",
    };
    phase = "nested_raw_pricing_acceptance";
    const accepted = await client.query("select private.valid_registry_openrouter_route_fact_candidate_v1($1::jsonb) as valid", [JSON.stringify(candidate)]);
    phase = "oversized_raw_pricing_rejection";
    const oversized = await client.query("select private.valid_registry_openrouter_route_fact_candidate_v1($1::jsonb) as valid",
      [JSON.stringify({ ...candidate, facts: { ...candidate.facts, rawPricingValues: { prompt: "x".repeat(8200) } } })]);
    if (accepted.rows[0]?.valid !== true || oversized.rows[0]?.valid !== false) fail("RAW_PRICING_VALIDATION_FAILED");

    phase = "privilege_preservation_check";
    const privilege = await client.query(`select
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as validator_owner,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as auth_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_function_privilege('public',$1,'EXECUTE') as public_denied`, [VALIDATOR]);
    if (Object.values(privilege.rows[0] ?? {}).some((value) => value !== true)) fail("PRIVILEGE_PRESERVATION_FAILED");

    phase = "rollback_check";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    if (Number(after.rows[0]?.migration_count) !== BASELINE_COUNT || after.rows[0]?.latest_version !== BASELINE_VERSION) {
      fail("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: base.server_version,
      nestedRawPricingAccepted: true, oversizedRawPricingRejected: true, authorityAndGrantsPreserved: true,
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
  process.stderr.write(`${phase}:${message ?? code ?? "OPENROUTER_RAW_PRICING_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
