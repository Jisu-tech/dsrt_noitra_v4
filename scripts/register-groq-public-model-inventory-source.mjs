import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { canonicalize } from "../packages/admission/node_modules/json-canonicalize/dist/index.mjs";
import { parseRegistryModelInventoryCaptureV1 } from "@noitra/registry";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const WORKSPACE_ID = "b89a870c-1aab-4670-8060-e24fdf06c923";
const GROQ_PROVIDER_ID = "eb007244-6195-4b27-a85e-9c2c7b5c8744";
const MIGRATION_COUNT = 265;
const MIGRATION_HEAD = "20261206000010";
const SOURCE_KEY = "groq.public-models";
const SOURCE_REVISION = "groq-public-models-2026-12-v1";
const PARSER_REVISION = "groq.public-models.html.v1";
const SOURCE_PATH = "/docs/models";
const MAX_BYTES = 1_048_576;
const CACHE_DIR = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\groq-public-inventory";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function fail(code) { throw new Error(code); }
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function stableUuid(namespace) {
  const bytes = createHash("sha256").update(namespace, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function databaseTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expected = process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || expected !== PROJECT_REF || !connectionString || !caFile) fail("HOSTED_TARGET_CONFIGURATION_INVALID");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${PROJECT_REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${PROJECT_REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}
function slotAt(now = new Date()) {
  const hour = Math.floor(now.getUTCHours() / 6) * 6;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour)).toISOString();
}

async function capturePublicInventory() {
  const url = new URL(SOURCE_PATH, "https://console.groq.com");
  let response;
  try {
    response = await fetch(url, { method: "GET", headers: { accept: "text/html" }, redirect: "manual",
      signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    const code = typeof error === "object" && error !== null && "cause" in error && error.cause
      && typeof error.cause === "object" && "code" in error.cause ? error.cause.code : undefined;
    fail(typeof code === "string" && /^(?:ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET)$/u.test(code)
      ? `PUBLIC_SOURCE_${code}` : "PUBLIC_SOURCE_FETCH_FAILED");
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    fail("PUBLIC_SOURCE_REDIRECT_REJECTED");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    fail("PUBLIC_SOURCE_STATUS_REJECTED");
  }
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/html") {
    await response.body?.cancel().catch(() => undefined);
    fail("PUBLIC_SOURCE_CONTENT_TYPE_REJECTED");
  }
  const length = response.headers.get("content-length");
  if (length !== null && (!/^(0|[1-9][0-9]*)$/u.test(length) || Number(length) > MAX_BYTES)) {
    await response.body?.cancel().catch(() => undefined);
    fail("PUBLIC_SOURCE_SIZE_REJECTED");
  }
  if (!response.body) fail("PUBLIC_SOURCE_BODY_MISSING");
  const reader = response.body.getReader();
  const chunks = [];
  let byteLength = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    byteLength += value.byteLength;
    if (byteLength > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      fail("PUBLIC_SOURCE_SIZE_REJECTED");
    }
    chunks.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(chunks);
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { fail("PUBLIC_SOURCE_UTF8_INVALID"); }
  if (bytes.byteLength < 1) fail("PUBLIC_SOURCE_EMPTY");
  return { bytes, fetchedAtUtc: new Date().toISOString(), verifiedUri: url.origin + url.pathname };
}

async function main() {
  const { connectionString, caFile } = databaseTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-groq-public-model-inventory-onboarding" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const baseline = await client.query(`select current_database() as database_name,current_user as database_role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as migration_head,
      (select id from public.registry_providers where provider_key='groq') as groq_provider_id,
      exists(select 1 from public.workspaces where id=$1 and state='active') as workspace_active,
      (select count(*)::integer from public.memberships m join auth.users u on u.id=m.user_id
        where m.workspace_id=$1 and m.role='owner' and m.state='active' and u.email_confirmed_at is not null) as confirmed_owner_count,
      (select m.user_id from public.memberships m join auth.users u on u.id=m.user_id
        where m.workspace_id=$1 and m.role='owner' and m.state='active' and u.email_confirmed_at is not null limit 1) as actor_id`,
    [WORKSPACE_ID]);
    const state = baseline.rows[0];
    if (!state || state.database_name !== "postgres" || state.database_role !== "postgres"
      || Number(state.migration_count) !== MIGRATION_COUNT || state.migration_head !== MIGRATION_HEAD
      || state.groq_provider_id !== GROQ_PROVIDER_ID || state.workspace_active !== true
      || Number(state.confirmed_owner_count) !== 1 || !UUID.test(state.actor_id ?? "")) fail("HOSTED_SOURCE_BASELINE_MISMATCH");

    const sourceScope = {
      schemaVersion: 1,
      providerKey: "groq",
      sourceKey: SOURCE_KEY,
      sourceRevision: SOURCE_REVISION,
      request: { method: "GET", origin: "https://console.groq.com", path: SOURCE_PATH, query: null,
        authentication: "none", redirects: "rejected" },
      parserRevision: PARSER_REVISION,
      capturedFields: ["provider_model_id", "provider_display_name"],
      facts: ["publicly_listed_model_identity_candidates"],
      excludedFacts: ["account_availability", "deployment_identity", "endpoint_approval", "capability_approval",
        "tariff", "route_eligibility", "provider_send_authority", "prompt_send_authority"],
    };
    const manifestBody = {
      schemaVersion: 1,
      id: stableUuid(`noitra:${PROJECT_REF}:${SOURCE_KEY}:${SOURCE_REVISION}`),
      providerId: state.groq_provider_id,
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
    const manifest = { ...manifestBody, manifestDigest: sha256(canonicalize(manifestBody)) };
    const capture = await capturePublicInventory();
    const responseDigest = sha256(capture.bytes);
    const page = {
      schemaVersion: 1, providerId: state.groq_provider_id, sourceManifestId: manifest.id, sourceKey: SOURCE_KEY,
      sourceScopeDigest: manifest.coverageScopeDigest, pageIndex: 0, verifiedUri: capture.verifiedUri,
      requestCursorDigest: null, responseDigest, nextCursorDigest: null, responseSchemaRevision: PARSER_REVISION,
      fetchedAtUtc: capture.fetchedAtUtc, decodedByteLength: capture.bytes.byteLength,
      bodyBytes: new Uint8Array(capture.bytes),
    };
    const { bodyBytes, ...pageMetadata } = page;
    const candidates = parseRegistryModelInventoryCaptureV1({ manifest, expectedProviderId: state.groq_provider_id,
      pages: [{ metadata: pageMetadata, observationId: randomUUID(), bodyBytes }] });

    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(`${CACHE_DIR}\\${responseDigest}.html`, capture.bytes, { flag: "wx" }).catch((error) => {
      if (error?.code !== "EEXIST") throw error;
    });
    await client.query("begin");
    transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    const registered = await client.query(`select private.register_registry_source_manifest_v1(
      $1::jsonb,$2::uuid,$3::text,$4::text,$5::timestamptz) as receipt`,
    [JSON.stringify(manifest), state.actor_id, "OWNER_APPROVED_PUBLIC_MODEL_INVENTORY_SCAN", responseDigest, slotAt()]);
    const receipt = registered.rows[0]?.receipt;
    if (!receipt || receipt.schemaVersion !== 1 || receipt.manifestId !== manifest.id || !UUID.test(receipt.syncJobId ?? "")
      || receipt.approvalState !== "approved" || typeof receipt.replayed !== "boolean") fail("SOURCE_REGISTRATION_RECEIPT_INVALID");
    await client.query("commit");
    transactionOpen = false;
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, provider: "groq", source: SOURCE_KEY,
      modelCandidates: candidates.length, selectedModelPresent: candidates.some((candidate) => candidate.modelId === "openai/gpt-oss-20b"), responseDigest,
      scanJobId: receipt.syncJobId, state: "approved_and_queued", replayed: receipt.replayed,
      routeAuthorityGranted: false, taskPromptOrApiKeySent: false })}\n`);
  } catch (error) {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve original error */ } }
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
      ? error.message : typeof error === "object" && error !== null && "code" in error
        && typeof error.code === "string" && /^\d{5}$/u.test(error.code) ? error.code : "GROQ_INVENTORY_REGISTRATION_FAILED";
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  } finally {
    if (connected) await client.end();
  }
}

main();
