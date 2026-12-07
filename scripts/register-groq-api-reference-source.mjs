import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { canonicalize } from "../packages/admission/node_modules/json-canonicalize/dist/index.mjs";
import { captureRegistrySourcePagesV1, parseRegistryGroqEndpointFactsCaptureV1 } from "@noitra/registry";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const WORKSPACE_ID = "b89a870c-1aab-4670-8060-e24fdf06c923";
const PROVIDER_ID = "eb007244-6195-4b27-a85e-9c2c7b5c8744";
const SOURCE_KEY = "groq.public-api-reference";
const SOURCE_REVISION = "groq-api-reference-2026-12-v2";
const PARSER_REVISION = "groq.api-reference.html.v1";
const SOURCE_PATH = "/docs/api-reference";
const MAX_BYTES = 5_242_880;
const CACHE_DIRECTORY = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\groq-public-evidence";
const MANIFEST_PATH = path.resolve(`docs/registry-sources/groq-api-reference-manifest-${SOURCE_REVISION}.json`);

function fail(code) { throw new Error(code); }
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function stableUuid(value) {
  const bytes = createHash("sha256").update(value, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function slotAt(now = new Date()) {
  const hour = Math.floor(now.getUTCHours() / 6) * 6;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour)).toISOString();
}
function databaseTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expected = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || expected !== PROJECT_REF || !urlText || !caFile) fail("HOSTED_TARGET_CONFIGURATION_INVALID");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${PROJECT_REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${PROJECT_REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}
function makeManifest() {
  const sourceScope = {
    schemaVersion: 1,
    providerKey: "groq",
    sourceKey: SOURCE_KEY,
    sourceRevision: SOURCE_REVISION,
    request: { method: "GET", origin: "https://console.groq.com", path: SOURCE_PATH,
      query: null, authentication: "none", redirects: "rejected" },
    parserRevision: PARSER_REVISION,
    capturedFields: ["chat_completions_method", "chat_completions_endpoint", "request_model_and_messages_fields",
      "non_streaming_default", "response_model_identity", "response_token_usage"],
    excludedFacts: ["account_availability", "endpoint_approval", "tariff", "route_eligibility",
      "data_policy", "credential_entitlement", "prompt_send_authority"],
  };
  const body = {
    schemaVersion: 1,
    id: stableUuid(`noitra:${PROJECT_REF}:${SOURCE_KEY}:${SOURCE_REVISION}`),
    providerId: PROVIDER_ID,
    sourceKey: SOURCE_KEY,
    revision: SOURCE_REVISION,
    approvalState: "approved",
    host: "console.groq.com",
    paths: [SOURCE_PATH],
    credentialRole: null,
    responseSchemaRevision: PARSER_REVISION,
    coverageScopeDigest: sha256(canonicalize(sourceScope)),
    pagination: { kind: "none" },
    requestTimeoutMs: 15_000,
    maxPages: 1,
    maxDecodedBytes: MAX_BYTES,
  };
  return { ...body, manifestDigest: sha256(canonicalize(body)) };
}
function safeCode(error) {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && (/^\d{5}$/u.test(error.code) || ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET",
      "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(error.code))) return error.code;
  return "GROQ_API_REFERENCE_REGISTRATION_FAILED";
}

async function main() {
  let stage = "configuration";
  const { urlText, caFile } = databaseTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const manifest = makeManifest();
  stage = "public_capture";
  const pages = await captureRegistrySourcePagesV1({ manifest, maxPages: 1, maxTotalBytes: MAX_BYTES });
  const page = pages[0];
  if (!page) fail("API_REFERENCE_CAPTURE_EMPTY");
  const observationId = randomUUID();
  const { bodyBytes, ...metadata } = page;
  stage = "api_reference_parse";
  const candidate = parseRegistryGroqEndpointFactsCaptureV1({ manifest, expectedProviderId: PROVIDER_ID,
    pages: [{ metadata, observationId, bodyBytes }] });
  const responseDigest = sha256(bodyBytes);

  stage = "evidence_persistence";
  const cachePath = path.join(CACHE_DIRECTORY, `api-reference-${responseDigest}.html`);
  await mkdir(path.dirname(cachePath), { recursive: true });
  try { await writeFile(cachePath, bodyBytes, { flag: "wx" }); }
  catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const priorBytes = await readFile(cachePath);
    if (sha256(priorBytes) !== responseDigest) fail("API_REFERENCE_CACHE_DIGEST_CONFLICT");
  }
  await mkdir(path.dirname(MANIFEST_PATH), { recursive: true });
  try { await writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" }); }
  catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const existing = JSON.parse(await readFile(MANIFEST_PATH, "utf8"));
    if (canonicalize(existing) !== canonicalize(manifest)) fail("API_REFERENCE_MANIFEST_CONFLICT");
  }

  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-api-reference-source-registration" });
  let connected = false;
  let transactionOpen = false;
  try {
    stage = "database_connect";
    await client.connect(); connected = true;
    stage = "database_precondition";
    const baseline = await client.query(`select current_database() as db,current_user as role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as migration_head,
      (select id from public.registry_providers where provider_key='groq') as provider_id,
      exists(select 1 from public.workspaces where id=$1 and state='active') as workspace_active,
      (select array_agg(user_id::text order by user_id) from public.memberships
        where workspace_id=$1 and role='owner' and state='active') as owner_ids,
      to_regclass('public.registry_groq_endpoint_facts_candidates') is not null as endpoint_candidate_table`, [WORKSPACE_ID]);
    const state = baseline.rows[0];
    if (!state || state.db !== "postgres" || state.role !== "postgres" || Number(state.migration_count) !== 271
      || state.migration_head !== "20261207000006" || state.provider_id !== PROVIDER_ID || state.workspace_active !== true
      || state.endpoint_candidate_table !== true || !Array.isArray(state.owner_ids) || state.owner_ids.length !== 1) {
      fail("HOSTED_SOURCE_REGISTRATION_PRECONDITION_FAILED");
    }
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'");
    stage = "source_registration_rpc";
    const result = await client.query(`select private.register_registry_source_manifest_v1(
      $1::jsonb,$2::uuid,$3::text,$4::text,$5::timestamptz) as receipt`,
    [JSON.stringify(manifest), state.owner_ids[0], "OWNER_APPROVED_PUBLIC_DOCS_CAPTURE", responseDigest, slotAt()]);
    const receipt = result.rows[0]?.receipt;
    if (!receipt || receipt.schemaVersion !== 1 || receipt.manifestId !== manifest.id
      || !/^[0-9a-f-]{36}$/iu.test(receipt.syncJobId ?? "") || receipt.approvalState !== "approved"
      || typeof receipt.replayed !== "boolean") fail("REGISTRY_SOURCE_RECEIPT_INVALID");
    await client.query("commit"); transactionOpen = false;
    stage = "complete";
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, sourceKey: SOURCE_KEY,
      manifestId: manifest.id, scanJobId: receipt.syncJobId, responseDigest,
      candidateFacts: candidate.operation, cachedResponsePath: cachePath,
      state: "approved_and_queued", replayed: receipt.replayed,
      routeAuthorityGranted: false, modelPromptOrCredentialSent: false })}\n`);
  } catch (error) {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    const code = safeCode(error);
    const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name) ? error.name : "UnknownError";
    process.stderr.write(`${code}:${stage}:${name}\n`);
    process.exitCode = 1;
    return;
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

main().catch((error) => {
  process.stderr.write(`${safeCode(error)}\n`);
  process.exitCode = 1;
});
