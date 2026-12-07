import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 168;
const BASELINE_VERSION = "20261127000005";
const MIGRATION = "20261127000006_registry_capture_catalog_publication.sql";
const SIGNATURE = "private.publish_registry_capture_catalog_v1(uuid,uuid,bigint,text,bigint,text,timestamptz,uuid,uuid[])";

function config() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) throw new Error("HOSTED_DB_QUALIFICATION_CONFIG_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432"))) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { ref, urlText, caFile };
}

function body(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

async function main() {
  const { ref, urlText, caFile } = config();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-catalog-publication-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    const row = baseline.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    await client.query("begin"); transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-catalog-publication-qualification',0))");
    await client.query(body(await readFile(resolve("supabase/migrations", MIGRATION), "utf8")));
    await client.query("reset role");
    const grants = await client.query(`select to_regprocedure($1) is not null as function_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as owner,
      has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_allowed,
      not has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') as scanner_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('public',$1,'EXECUTE') as public_denied,
      position('registry_scan_completions' in pg_get_functiondef(to_regprocedure($1)))>0 as capture_bound,
      position('registry_staging_pages' in pg_get_functiondef(to_regprocedure($1)))>0 as page_evidence_bound`, [SIGNATURE]);
    const g = grants.rows[0];
    if (g.function_present !== true || g.owner !== "noitra_rpc_owner" || Object.entries(g)
      .filter(([key]) => key !== "owner")
      .some(([, value]) => value !== true)) throw new Error("MIGRATION_PRIVILEGE_OR_SOURCE_POSTCONDITION_FAILED");
    await client.query("savepoint invalid_request");
    let invalidRejected = false;
    let invalidFailureCode = "";
    try {
      await client.query("set local role noitra_rpc_owner");
      await client.query("select private.publish_registry_capture_catalog_v1($1::uuid,$2::uuid,$3::bigint,$4::text,$5::bigint,$6::text,$7::timestamptz,$8::uuid,$9::uuid[])",
        [null, null, null, null, null, null, null, null, null]);
    } catch (error) {
      invalidRejected = typeof error === "object" && error !== null && "code" in error && error.code === "P0001"
        && "message" in error && typeof error.message === "string" && error.message.includes("INVALID_REQUEST");
      invalidFailureCode = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
        ? error.message : "UNKNOWN";
    }
    await client.query("rollback to savepoint invalid_request");
    await client.query("release savepoint invalid_request");
    if (!invalidRejected) throw new Error(`INVALID_INPUT_NOT_REJECTED:${invalidFailureCode}`);
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is null as function_absent`, [SIGNATURE]);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_version !== BASELINE_VERSION || final.function_absent !== true) {
      throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.version, migration: MIGRATION,
      publisherOnlyGrant: true, captureAndPageEvidenceBound: true, invalidInputRejected: true,
      transaction: "rolled_back", migrationCountAfter: Number(final.migration_count), latestVersionAfter: final.latest_version })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve the original error */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code : "QUALIFICATION_ERROR";
  const rawMessage = error instanceof Error ? error.message : "HOSTED_REGISTRY_PUBLICATION_QUALIFICATION_FAILED";
  const safeMessage = rawMessage.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]")
    .replace(/[^A-Za-z0-9_.: -]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 180);
  process.stderr.write(`${code}:${safeMessage || "HOSTED_REGISTRY_PUBLICATION_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});


