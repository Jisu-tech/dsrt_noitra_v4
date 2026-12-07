import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { canonicalize } from "../packages/admission/node_modules/json-canonicalize/dist/index.mjs";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 167;
const BASELINE_VERSION = "20261127000004";
const MIGRATION = "20261127000005_registry_source_operator_onboarding.sql";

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
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText, caFile };
}

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;"
    || lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

function manifest(providerId) {
  const value = { schemaVersion: 1, id: randomUUID(), providerId, sourceKey: "qualifier.fixture",
    revision: "qualification.v1", approvalState: "approved", host: "example.com", paths: ["/"], credentialRole: null,
    responseSchemaRevision: "qualification.v1", coverageScopeDigest: randomBytes(32).toString("hex"),
    pagination: { kind: "none" }, requestTimeoutMs: 1000, maxPages: 1, maxDecodedBytes: 1024 };
  value.manifestDigest = createHash("sha256").update(canonicalize(value), "utf8").digest("hex");
  return value;
}

async function main() {
  const { ref, urlText, caFile } = config();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-source-onboarding-rollback-qualification" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const baseline = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version`);
    const row = baseline.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT || row.latest_version !== BASELINE_VERSION) {
      throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    await client.query("begin");
    transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:registry-source-onboarding-qualification',0))");
    await client.query(migrationBody(await readFile(resolve("supabase/migrations", MIGRATION), "utf8")));
    await client.query("reset role");

    const seed = await client.query(`select (select id from public.registry_providers order by provider_key limit 1) as provider_id,
      (select id from auth.users order by created_at limit 1) as actor_id`);
    const { provider_id: providerId, actor_id: actorId } = seed.rows[0];
    if (!providerId || !actorId) throw new Error("QUALIFICATION_FIXTURE_UNAVAILABLE");
    const sourceManifest = manifest(providerId);
    const evidenceDigest = randomBytes(32).toString("hex");
    const args = [JSON.stringify(sourceManifest), actorId, "QUALIFICATION_TEST", evidenceDigest, "2000-01-01T00:00:00Z"];
    const first = await client.query("select private.register_registry_source_manifest_v1($1::jsonb,$2::uuid,$3::text,$4::text,$5::timestamptz) as receipt", args);
    const firstReceipt = first.rows[0]?.receipt;
    if (firstReceipt?.manifestId !== sourceManifest.id || firstReceipt?.approvalState !== "approved" || firstReceipt?.replayed !== false) {
      throw new Error("REGISTRY_ONBOARDING_INITIAL_RECEIPT_INVALID");
    }
    const replay = await client.query("select private.register_registry_source_manifest_v1($1::jsonb,$2::uuid,$3::text,$4::text,$5::timestamptz) as receipt", args);
    const replayReceipt = replay.rows[0]?.receipt;
    if (replayReceipt?.syncJobId !== firstReceipt.syncJobId || replayReceipt?.replayed !== true) {
      throw new Error("REGISTRY_ONBOARDING_REPLAY_INVALID");
    }
    await client.query("savepoint invalid_credential_source");
    let credentialRejected = false;
    try {
      const badManifest = { ...sourceManifest, id: randomUUID(), credentialRole: "provider.api_key" };
      const { manifestDigest: _oldDigest, ...body } = badManifest;
      badManifest.manifestDigest = createHash("sha256").update(canonicalize(body), "utf8").digest("hex");
      await client.query("select private.register_registry_source_manifest_v1($1::jsonb,$2::uuid,$3::text,$4::text,$5::timestamptz)",
        [JSON.stringify(badManifest), actorId, "QUALIFICATION_TEST", randomBytes(32).toString("hex"), "2000-01-01T00:00:00Z"]);
    } catch (error) { credentialRejected = error instanceof Error && error.message === "INVALID_REGISTRY_SOURCE_REVIEW"; }
    await client.query("rollback to savepoint invalid_credential_source");
    await client.query("release savepoint invalid_credential_source");
    if (!credentialRejected) throw new Error("CREDENTIAL_SOURCE_NOT_REJECTED");

    const post = await client.query(`select
      to_regclass('public.registry_source_manifest_reviews') is not null as reviews_table,
      to_regprocedure('private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)') is not null as register_rpc,
      has_function_privilege('noitra_registry_operator','private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)','EXECUTE') as operator_execute,
      has_function_privilege('postgres','private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)','EXECUTE') as admin_execute,
      not has_function_privilege('noitra_web','private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)','EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker','private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)','EXECUTE') as worker_denied,
      not has_function_privilege('authenticated','private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)','EXECUTE') as auth_denied,
      not has_function_privilege('public','private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)','EXECUTE') as public_denied,
      (select count(*) from public.registry_source_manifest_reviews where source_manifest_id=$1)=1 as one_review,
      (select count(*) from public.registry_sync_jobs where id=$2 and state='ready')=1 as one_ready_job`,
      [sourceManifest.id, firstReceipt.syncJobId]);
    if (Object.values(post.rows[0]).some((value) => value !== true)) throw new Error("MIGRATION_POSTCONDITION_FAILED");
    await client.query("rollback");
    transactionOpen = false;
    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('public.registry_source_manifest_reviews') is null as reviews_absent,
      to_regprocedure('private.register_registry_source_manifest_v1(jsonb,uuid,text,text,timestamptz)') is null as rpc_absent`);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_version !== BASELINE_VERSION
      || final.reviews_absent !== true || final.rpc_absent !== true) throw new Error("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: row.version, migration: MIGRATION,
      approvedRegistrationAndEnqueue: true, exactReplayIdempotent: true, credentialSourcesRejected: true,
      roleIsolation: true, transaction: "rolled_back", migrationCountAfter: Number(final.migration_count),
      latestVersionAfter: final.latest_version })}\n`);
  } finally {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve the original error */ } }
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const text = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  process.stderr.write(`${/^[A-Za-z][A-Za-z0-9_.: -]{0,250}$/u.test(text) ? text : "HOSTED_MIGRATION_QUALIFICATION_FAILED"}\n`);
  process.exitCode = 1;
});
