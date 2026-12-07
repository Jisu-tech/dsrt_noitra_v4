import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DIGEST = /^[0-9a-f]{64}$/u;
const ALLOWED = new Set(["--review-report", "--reviewer-id", "--reason-code", "--confirm"]);
const CONFIRMATION = "IDENTITY_FACTS_ONLY_NO_ROUTE_AUTHORITY";

function fail(code) { throw new Error(code); }

function parseArgs(values) {
  if (values.length % 2 !== 0) fail("ARGUMENTS_INVALID");
  const args = new Map();
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    const value = values[index + 1];
    if (!ALLOWED.has(key) || args.has(key) || !value || value.startsWith("--")) fail("ARGUMENTS_INVALID");
    args.set(key, value);
  }
  if (args.size !== ALLOWED.size) fail("ARGUMENTS_REQUIRED");
  const reviewerId = args.get("--reviewer-id");
  const reasonCode = args.get("--reason-code");
  if (!UUID.test(reviewerId) || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(reasonCode)) fail("REVIEWER_OR_REASON_INVALID");
  if (args.get("--confirm") !== CONFIRMATION) fail("EXPLICIT_REVIEW_CONFIRMATION_REQUIRED");
  const reportPath = path.resolve(args.get("--review-report"));
  const relative = path.relative(ROOT, reportPath);
  if (!path.isAbsolute(args.get("--review-report")) || relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    fail("REVIEW_REPORT_MUST_BE_OUTSIDE_REPOSITORY");
  }
  return { reviewerId, reasonCode, reportPath };
}

function reviewReport(bytes) {
  let report;
  try { report = JSON.parse(bytes.toString("utf8")); } catch { fail("REVIEW_REPORT_INVALID_JSON"); }
  const scanJobId = report?.capture?.syncJobId;
  const scanFence = report?.capture?.scanFence;
  const manifestId = report?.source?.manifestId;
  const entries = report?.inventory?.entries;
  const count = report?.inventory?.count;
  const candidateSetDigest = report?.inventory?.orderedCandidateSetDigest;
  const expectedSourceKeys = "host,manifestDigest,manifestId,parserRevision,paths,providerKey,revision,scopeDigest,sourceKey";
  const expectedCaptureKeys = "fetchedAtUtc,observationId,responseDigest,scanFence,sourceDigest,syncJobId,verifiedUri";
  if (report?.schemaVersion !== 1 || report?.reviewPurpose !== "identity_inventory_only"
    || report?.authority !== "candidate_only_no_route_authority" || report?.projectRef !== REF
    || !UUID.test(scanJobId) || !/^[1-9][0-9]{0,18}$/u.test(String(scanFence))
    || !UUID.test(manifestId) || !Array.isArray(entries) || entries.length < 1 || entries.length !== count
    || !DIGEST.test(candidateSetDigest) || !report?.reviewBoundaries?.length
    || Object.keys(report.source ?? {}).sort().join(",") !== expectedSourceKeys
    || Object.keys(report.capture ?? {}).sort().join(",") !== expectedCaptureKeys
    || !Array.isArray(report.inventory.facts) || report.inventory.facts.join(",") !== "modelId,displayName") {
    fail("REVIEW_REPORT_SCOPE_INVALID");
  }
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || Object.keys(entry).sort().join(",") !== "candidateDigest,displayName,evidence,lifecycle,modelId") {
      fail("REVIEW_REPORT_ENTRY_SHAPE_INVALID");
    }
    if (typeof entry?.modelId !== "string" || entry.modelId.length < 1 || entry.modelId.length > 512
      || /[\u0000-\u0020\u007f]/u.test(entry.modelId) || !DIGEST.test(entry.candidateDigest)
      || !Array.isArray(entry.evidence) || entry.evidence.length < 1) fail("REVIEW_REPORT_ENTRY_INVALID");
    if (seen.has(entry.modelId)) fail("REVIEW_REPORT_DUPLICATE_MODEL_ID");
    seen.add(entry.modelId);
  }
  const recomputed = createHash("sha256").update(entries.map((entry) => entry.candidateDigest).join("\n")).digest("hex");
  if (recomputed !== candidateSetDigest) fail("REVIEW_REPORT_DIGEST_MISMATCH");
  return { scanJobId, scanFence: String(scanFence), manifestId, candidateCount: count, candidateSetDigest,
    reviewEvidenceDigest: createHash("sha256").update(bytes).digest("hex"),
    source: report.source, capture: report.capture, entries };
}

function databaseTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432"))) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const reportBytes = await readFile(args.reportPath);
  const report = reviewReport(reportBytes);
  const { urlText, caFile } = databaseTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-model-identity-review" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    await client.query("begin");
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    const source = await client.query(`select p.provider_key as "providerKey", m.id as "manifestId",
        m.source_key as "sourceKey", m.revision, m.host, m.paths,
        m.response_schema_revision as "parserRevision", m.manifest_digest as "manifestDigest",
        c.source_scope_digest as "scopeDigest", c.source_digest as "sourceDigest",
        c.scan_fence::text as "scanFence", o.id as "observationId", o.verified_uri as "verifiedUri",
        o.captured_payload_digest as "responseDigest", o.fetched_at as "fetchedAtUtc"
      from public.registry_scan_completions c
      join public.registry_providers p on p.id=c.provider_id
      join public.registry_source_manifests m on m.id=$3::uuid and m.provider_id=c.provider_id
        and m.approval_state='approved' and m.credential_role is null and m.id=any(c.manifest_ids)
      join public.registry_staging_pages sp on sp.sync_job_id=c.sync_job_id and sp.fence=c.scan_fence
        and sp.source_manifest_id=m.id
      join public.registry_observations o on o.id=sp.observation_id and o.provider_id=c.provider_id
        and o.source_manifest_id=m.id and o.scope_digest=c.source_scope_digest
        and o.coverage_status='complete' and o.captured_payload_digest=sp.response_digest
      where c.sync_job_id=$1::uuid and c.scan_fence=$2::bigint`,
    [report.scanJobId, report.scanFence, report.manifestId]);
    if (source.rows.length !== 1) fail("REVIEW_REPORT_SOURCE_BINDING_MISMATCH");
    const sourceRow = source.rows[0];
    const expectedSource = { providerKey: sourceRow.providerKey, manifestId: sourceRow.manifestId,
      sourceKey: sourceRow.sourceKey, revision: sourceRow.revision, host: sourceRow.host, paths: sourceRow.paths,
      parserRevision: sourceRow.parserRevision, manifestDigest: sourceRow.manifestDigest,
      scopeDigest: sourceRow.scopeDigest };
    const expectedCapture = { syncJobId: report.scanJobId, scanFence: sourceRow.scanFence,
      sourceDigest: sourceRow.sourceDigest, observationId: sourceRow.observationId,
      verifiedUri: sourceRow.verifiedUri, responseDigest: sourceRow.responseDigest,
      fetchedAtUtc: new Date(sourceRow.fetchedAtUtc).toISOString() };
    if (!isDeepStrictEqual(sourceRow.scanFence, report.scanFence)
      || !isDeepStrictEqual(expectedSource, report.source) || !isDeepStrictEqual(expectedCapture, report.capture)) {
      fail("REVIEW_REPORT_SOURCE_BINDING_MISMATCH");
    }
    const authoritative = await client.query(`select c.model_id as "modelId",
        c.candidate->>'displayName' as "displayName", c.candidate->>'lifecycle' as lifecycle,
        c.candidate_digest as "candidateDigest", c.candidate->'evidence' as evidence
      from public.registry_model_inventory_candidates c
      join public.registry_scan_completions s on s.sync_job_id=c.sync_job_id and s.scan_fence=c.scan_fence
        and s.provider_id=c.provider_id
      where c.sync_job_id=$1::uuid and c.scan_fence=$2::bigint and c.source_manifest_id=$3::uuid
      order by c.model_id`, [report.scanJobId, report.scanFence, report.manifestId]);
    if (authoritative.rows.length !== report.candidateCount
      || authoritative.rows.some((row, index) => !isDeepStrictEqual(row, report.entries[index]))) {
      fail("REVIEW_REPORT_DATABASE_BINDING_MISMATCH");
    }
    const result = await client.query(`select private.review_registry_model_identity_candidates_v1(
      $1::uuid,$2::bigint,$3::uuid,$4::integer,$5::text,$6::text,$7::uuid,$8::text) as receipt`,
    [report.scanJobId, report.scanFence, report.manifestId, report.candidateCount, report.candidateSetDigest,
      report.reviewEvidenceDigest, args.reviewerId, args.reasonCode]);
    const receipt = result.rows[0]?.receipt;
    if (!receipt || receipt.schemaVersion !== 1 || receipt.syncJobId !== report.scanJobId
      || receipt.scanFence !== report.scanFence || receipt.sourceManifestId !== report.manifestId
      || receipt.candidateCount !== report.candidateCount || !Number.isInteger(receipt.identityCount)
      || receipt.candidateSetDigest !== report.candidateSetDigest || !DIGEST.test(receipt.decisionDigest)
      || typeof receipt.replayed !== "boolean") fail("IDENTITY_REVIEW_RECEIPT_INVALID");
    await client.query("commit");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, syncJobId: receipt.syncJobId,
      sourceManifestId: receipt.sourceManifestId, candidateCount: receipt.candidateCount,
      identityCount: receipt.identityCount, candidateSetDigest: receipt.candidateSetDigest,
      decisionDigest: receipt.decisionDigest, replayed: receipt.replayed,
      routeAuthorityGranted: false })}\n`);
  } catch (error) {
    try { await client.query("rollback"); } catch { /* preserve the original failure */ }
    throw error;
  } finally { if (connected) await client.end(); }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${message ?? code ?? "REGISTRY_MODEL_IDENTITY_REVIEW_FAILED"}\n`);
  process.exitCode = 1;
});
