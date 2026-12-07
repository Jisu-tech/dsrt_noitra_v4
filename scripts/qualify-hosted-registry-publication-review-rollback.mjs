import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 169;
const BASELINE_VERSION = "20261127000006";
const MIGRATION = "20261127000007_registry_publication_review_leases.sql";
const REVIEW = "private.review_registry_publication_candidate_v1(uuid,text,bigint,text,timestamptz,uuid,uuid[],text,uuid,text)";
const CLAIM = "private.claim_registry_publication_job_v1(uuid,integer)";
const RENEW = "private.renew_registry_publication_job_v1(uuid,uuid,bigint,integer)";
const READ = "private.read_registry_publication_review_v1(uuid,uuid,bigint)";
const FAIL = "private.fail_registry_publication_job_v1(uuid,uuid,bigint,text,integer)";

function config() {
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (process.env.SUPABASE_PROJECT_REF !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) throw new Error("HOSTED_DB_QUALIFICATION_CONFIG_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${REF}` && url.port === "5432"))) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}

function migrationBody(source) {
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
  const { urlText, caFile } = config();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-publication-review-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_database() db,current_user role,current_setting('server_version') server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version`);
    const row = baseline.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    await client.query("begin"); transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:publication-review-qualification',0))");
    await client.query(migrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8")));
    await client.query("reset role");
    const permissions = await client.query(`select
      to_regclass('public.registry_publication_reviews') is not null review_table,
      to_regprocedure($1) is not null review_rpc,
      (select pg_get_userbyid(p.proowner) from pg_proc p where p.oid=to_regprocedure($1)) review_owner,
      has_function_privilege('noitra_registry_operator',$1,'EXECUTE') operator_review,
      not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') publisher_denied_review,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') worker_denied_review,
      not has_function_privilege('authenticated',$1,'EXECUTE') authenticated_denied_review,
      not has_function_privilege('public',$1,'EXECUTE') public_denied_review,
      to_regprocedure($2) is not null claim_rpc,
      has_function_privilege('noitra_registry_publisher',$2,'EXECUTE') publisher_claim,
      not has_function_privilege('noitra_worker',$2,'EXECUTE') worker_denied_claim,
      not has_function_privilege('noitra_registry_operator',$2,'EXECUTE') operator_denied_claim,
      has_function_privilege('noitra_registry_publisher',$3,'EXECUTE') publisher_renew,
      has_function_privilege('noitra_registry_publisher',$4,'EXECUTE') publisher_read,
      has_function_privilege('noitra_registry_publisher',$5,'EXECUTE') publisher_fail,
      not has_function_privilege('authenticated',$2,'EXECUTE') authenticated_denied_claim,
      exists(select 1 from pg_trigger where tgname='registry_publications_review_gate' and not tgisinternal) publication_review_gate`,
      [REVIEW, CLAIM, RENEW, READ, FAIL]);
    const p = permissions.rows[0];
    for (const [key, expected] of Object.entries({ review_table:true, review_rpc:true, review_owner:"noitra_rpc_owner",
      operator_review:true, publisher_denied_review:true, worker_denied_review:true, authenticated_denied_review:true,
      public_denied_review:true, claim_rpc:true, publisher_claim:true, worker_denied_claim:true, operator_denied_claim:true,
      publisher_renew:true, publisher_read:true, publisher_fail:true, authenticated_denied_claim:true, publication_review_gate:true })) {
      if (p[key] !== expected) throw new Error(`MIGRATION_PERMISSION_OR_GUARD_FAILED:${key}`);
    }
    await client.query("savepoint invalid_review");
    let rejected = false;
    try { await client.query("select private.review_registry_publication_candidate_v1(null,null,null,null,null,null,null,null,null,null)"); }
    catch (error) { rejected = typeof error === "object" && error !== null && error.code === "P0001"
      && typeof error.message === "string" && error.message.includes("INVALID_PUBLICATION_REVIEW"); }
    await client.query("rollback to savepoint invalid_review");
    await client.query("release savepoint invalid_review");
    if (!rejected) throw new Error("INVALID_REVIEW_INPUT_NOT_REJECTED");
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version,
      to_regclass('public.registry_publication_reviews') is null review_table_absent,
      to_regprocedure($1) is null review_rpc_absent`, [REVIEW]);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_version !== BASELINE_VERSION
      || final.review_table_absent !== true || final.review_rpc_absent !== true) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: row.server_version, migration: MIGRATION,
      operatorReviewAndPublisherLeaseGrants: true, workerAndAuthenticatedDenied: true,
      publicationBoundToReviewedParametersAndPartitions: true, invalidReviewRejected: true,
      transaction: "rolled_back", migrationCountAfter: Number(final.migration_count), latestVersionAfter: final.latest_version })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve the original failure */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "QUALIFICATION_ERROR";
  const raw = error instanceof Error ? error.message : "HOSTED_REGISTRY_PUBLICATION_QUALIFICATION_FAILED";
  const safe = raw.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replace(/[^A-Za-z0-9_.: -]/gu, " ")
    .replace(/\s+/gu, " ").trim().slice(0, 180);
  process.stderr.write(`${code}:${safe || "HOSTED_REGISTRY_PUBLICATION_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
