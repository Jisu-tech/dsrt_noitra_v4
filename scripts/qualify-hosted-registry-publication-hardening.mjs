import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 170;
const BASELINE_VERSION = "20261127000007";
const MIGRATION = "20261127000008_registry_publication_legacy_rpc_revocation.sql";
const LEGACY = "private.publish_registry_catalog(text,bigint,text,text,timestamptz,uuid,uuid,uuid,bigint,uuid,uuid[])";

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
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caPath = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!urlText || !caPath) throw new Error("HOSTED_DB_QUALIFICATION_CONFIG_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${REF}` && url.port === "5432"))) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  const ca = await readFile(caPath, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-publication-hardening-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_database() db,current_user role,current_setting('server_version') server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version,
      has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') publisher_privilege_before`, [LEGACY]);
    const row = baseline.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    await client.query("begin"); transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='60s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:publication-hardening-qualification',0))");
    await client.query(body(await readFile(resolve("supabase/migrations", MIGRATION), "utf8")));
    await client.query("reset role");
    const check = await client.query(`select to_regprocedure($1) is not null function_present,
      not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') publisher_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') operator_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') worker_denied,
      not has_function_privilege('noitra_web',$1,'EXECUTE') web_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') authenticated_denied,
      not has_function_privilege('public',$1,'EXECUTE') public_denied`, [LEGACY]);
    if (Object.values(check.rows[0]).some((value) => value !== true)) throw new Error("LEGACY_PUBLICATION_RPC_NOT_FULLY_REVOKED");
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version,
      has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') publisher_privilege_after`, [LEGACY]);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_version !== BASELINE_VERSION
      || final.publisher_privilege_after !== row.publisher_privilege_before) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: row.server_version,
      migration: MIGRATION, legacyPublisherRpcRevocation: true, rollbackVerified: true,
      migrationCountAfter: Number(final.migration_count), latestVersionAfter: final.latest_version })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve original error */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const raw = error instanceof Error ? error.message : "HOSTED_PUBLICATION_HARDENING_QUALIFICATION_FAILED";
  const safe = raw.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replace(/[^A-Za-z0-9_.: -]/gu, " ")
    .replace(/\s+/gu, " ").trim().slice(0, 180);
  process.stderr.write(`${safe || "HOSTED_PUBLICATION_HARDENING_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
