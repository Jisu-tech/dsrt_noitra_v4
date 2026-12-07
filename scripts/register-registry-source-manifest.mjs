import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { canonicalize } from "../packages/admission/node_modules/json-canonicalize/dist/index.mjs";

const { Client } = pg;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DIGEST = /^[0-9a-f]{64}$/u;
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/u;

function fail(code) { throw new Error(code); }

function parseArgs(args) {
  const parsed = new Map();
  const allowed = new Set(["--manifest", "--actor-id", "--reason-code", "--evidence-digest", "--slot-at"]);
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!allowed.has(key) || parsed.has(key) || !value || value.startsWith("--")) fail("ARGUMENTS_INVALID");
    parsed.set(key, value);
  }
  for (const key of allowed) if (!parsed.has(key)) fail("ARGUMENTS_REQUIRED");
  if (!UUID.test(parsed.get("--actor-id"))) fail("ACTOR_ID_INVALID");
  if (!REASON.test(parsed.get("--reason-code"))) fail("REASON_CODE_INVALID");
  if (!DIGEST.test(parsed.get("--evidence-digest"))) fail("EVIDENCE_DIGEST_INVALID");
  const slotAt = new Date(parsed.get("--slot-at"));
  if (!Number.isFinite(slotAt.valueOf()) || !/^\d{4}-\d\d-\d\dT\d\d:00:00(?:\.000)?Z$/u.test(parsed.get("--slot-at"))
    || ![0, 6, 12, 18].includes(slotAt.getUTCHours())) fail("SLOT_AT_INVALID");
  return { manifestFile: resolve(parsed.get("--manifest")), actorId: parsed.get("--actor-id"),
    reasonCode: parsed.get("--reason-code"), evidenceDigest: parsed.get("--evidence-digest"), slotAt: slotAt.toISOString() };
}

function validateTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expected = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!ref || ref !== "moikmkmowvizespxikas" || expected !== ref) fail("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if (!(url.protocol === "postgres:" || url.protocol === "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText, caFile };
}

function validateManifest(value) {
  const keys = ["schemaVersion", "id", "providerId", "sourceKey", "revision", "approvalState", "host", "paths",
    "credentialRole", "responseSchemaRevision", "coverageScopeDigest", "pagination", "requestTimeoutMs", "maxPages",
    "maxDecodedBytes", "manifestDigest"].sort();
  if (!value || typeof value !== "object" || Array.isArray(value)
    || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(keys)) fail("MANIFEST_SHAPE_INVALID");
  if (value.schemaVersion !== 1 || value.approvalState !== "approved" || value.credentialRole !== null
    || !UUID.test(value.id) || !UUID.test(value.providerId) || !DIGEST.test(value.coverageScopeDigest)
    || !DIGEST.test(value.manifestDigest) || !Array.isArray(value.paths) || value.paths.length < 1 || value.paths.length > 64
    || !value.paths.every((path) => typeof path === "string" && /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/u.test(path))
    || typeof value.host !== "string" || value.host !== value.host.toLowerCase() || value.host.includes(":")
    || value.host.includes("/") || value.host.includes("?") || value.host.includes("#") || value.host.includes("@")) {
    fail("MANIFEST_APPROVAL_OR_SCOPE_INVALID");
  }
  const { manifestDigest, ...body } = value;
  const observedDigest = createHash("sha256").update(canonicalize(body), "utf8").digest("hex");
  if (observedDigest !== manifestDigest) fail("MANIFEST_DIGEST_MISMATCH");
  return value;
}

function safeError(error) {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : "";
  return typeof code === "string" && (/^\d{5}$/u.test(code) || ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT",
    "ECONNRESET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code)) ? code : "REGISTRY_MANIFEST_REGISTRATION_FAILED";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = validateManifest(JSON.parse(await readFile(args.manifestFile, "utf8")));
  const { ref, urlText, caFile } = validateTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-source-onboarding" });
  try {
    await client.connect();
    await client.query("begin");
    await client.query("set transaction isolation level serializable");
    const result = await client.query("select private.register_registry_source_manifest_v1($1::jsonb,$2::uuid,$3::text,$4::text,$5::timestamptz) as receipt",
      [JSON.stringify(manifest), args.actorId, args.reasonCode, args.evidenceDigest, args.slotAt]);
    const receipt = result.rows[0]?.receipt;
    if (!receipt || receipt.schemaVersion !== 1 || receipt.manifestId !== manifest.id
      || !UUID.test(receipt.syncJobId) || receipt.approvalState !== "approved" || typeof receipt.replayed !== "boolean") {
      fail("REGISTRY_ONBOARDING_RECEIPT_INVALID");
    }
    await client.query("commit");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, manifestId: receipt.manifestId, syncJobId: receipt.syncJobId,
      state: "approved_and_queued", replayed: receipt.replayed })}\n`);
  } catch (error) {
    try { await client.query("rollback"); } catch { /* connection may already be gone */ }
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`${safeError(error)}\n`);
  process.exitCode = 1;
});
