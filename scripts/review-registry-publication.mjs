import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DIGEST = /^[0-9a-f]{64}$/u;
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/u;
const ALLOWED = new Set(["--job-id", "--catalog-key", "--expected-version", "--revision", "--expires-at",
  "--policy-revision-id", "--partition-ids", "--evidence-digest", "--reviewer-id", "--reason-code"]);

function fail(code) { throw new Error(code); }

function argsFrom(values) {
  const args = new Map();
  if (values.length % 2 !== 0) fail("ARGUMENTS_INVALID");
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index]; const value = values[index + 1];
    if (!ALLOWED.has(key) || args.has(key) || !value || value.startsWith("--")) fail("ARGUMENTS_INVALID");
    args.set(key, value);
  }
  if (args.size !== ALLOWED.size) fail("ARGUMENTS_REQUIRED");
  const get = (key) => args.get(key);
  const partitionIds = get("--partition-ids").split(",");
  const versionText = get("--expected-version");
  const expiry = new Date(get("--expires-at"));
  if (!UUID.test(get("--job-id")) || !UUID.test(get("--policy-revision-id")) || !UUID.test(get("--reviewer-id"))) fail("UUID_ARGUMENT_INVALID");
  if (!/^(0|[1-9][0-9]{0,18})$/u.test(versionText) || !Number.isSafeInteger(Number(versionText))) fail("EXPECTED_VERSION_INVALID");
  if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/u.test(get("--catalog-key"))) fail("CATALOG_KEY_INVALID");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/u.test(get("--revision"))) fail("REVISION_INVALID");
  if (!Number.isFinite(expiry.valueOf()) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(get("--expires-at"))) fail("EXPIRY_INVALID");
  if (!DIGEST.test(get("--evidence-digest")) || !REASON.test(get("--reason-code"))) fail("REVIEW_EVIDENCE_INVALID");
  if (partitionIds.length < 1 || partitionIds.length > 128 || !partitionIds.every((id) => UUID.test(id))
    || new Set(partitionIds.map((id) => id.toLowerCase())).size !== partitionIds.length) fail("PARTITION_SET_INVALID");
  return { jobId: get("--job-id"), catalogKey: get("--catalog-key"), expectedVersion: Number(versionText),
    revision: get("--revision"), expiresAt: expiry.toISOString(), policyRevisionId: get("--policy-revision-id"),
    partitionIds, evidenceDigest: get("--evidence-digest"), reviewerId: get("--reviewer-id"), reasonCode: get("--reason-code") };
}

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref) fail("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432"))) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}

async function main() {
  const review = argsFrom(process.argv.slice(2));
  const { urlText, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-publication-review" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    await client.query("begin");
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    const result = await client.query(`select private.review_registry_publication_candidate_v1(
      $1::uuid,$2::text,$3::bigint,$4::text,$5::timestamptz,$6::uuid,$7::uuid[],$8::text,$9::uuid,$10::text
    ) as receipt`, [review.jobId, review.catalogKey, review.expectedVersion, review.revision, review.expiresAt,
      review.policyRevisionId, review.partitionIds, review.evidenceDigest, review.reviewerId, review.reasonCode]);
    const receipt = result.rows[0]?.receipt;
    if (!receipt || receipt.schemaVersion !== 1 || receipt.publicationJobId !== review.jobId
      || receipt.state !== "ready" || !UUID.test(receipt.reviewId) || !DIGEST.test(receipt.decisionDigest)
      || typeof receipt.replayed !== "boolean") fail("PUBLICATION_REVIEW_RECEIPT_INVALID");
    await client.query("commit");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, publicationJobId: receipt.publicationJobId,
      reviewId: receipt.reviewId, decisionDigest: receipt.decisionDigest, state: receipt.state, replayed: receipt.replayed })}\n`);
  } catch (error) {
    try { await client.query("rollback"); } catch { /* preserve original failure */ }
    throw error;
  } finally { if (connected) await client.end(); }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${message ?? code ?? "REGISTRY_PUBLICATION_REVIEW_FAILED"}\n`);
  process.exitCode = 1;
});
