import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { canonicalize } from "../packages/admission/node_modules/json-canonicalize/dist/index.mjs";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 178;
const BASELINE_VERSION = "20261127000015";
const REVIEW_EVIDENCE = resolve("docs/registry-sources/openrouter-route-facts-review.md");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
let phase = "config";

function fail(code) { throw new Error(code); }
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }

function validateTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expected = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || expected !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, urlText, caFile };
}

async function fetchPublicCatalog() {
  const response = await fetch("https://openrouter.ai/api/v1/models", {
    method: "GET", headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(15_000),
  });
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    fail("OPENROUTER_CATALOG_REDIRECT_REJECTED");
  }
  if (!response.ok || (contentType !== "application/json" && !contentType?.endsWith("+json"))) {
    await response.body?.cancel().catch(() => {});
    fail("OPENROUTER_CATALOG_NOT_PUBLIC_JSON");
  }
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > 5_242_880) {
    await response.body?.cancel().catch(() => {});
    fail("OPENROUTER_CATALOG_TOO_LARGE");
  }
  const reader = response.body?.getReader();
  if (!reader) fail("OPENROUTER_CATALOG_BODY_MISSING");
  const chunks = [];
  let byteLength = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > 5_242_880) {
      await reader.cancel().catch(() => {});
      fail("OPENROUTER_CATALOG_TOO_LARGE");
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  let decoded;
  try { decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { fail("OPENROUTER_CATALOG_JSON_INVALID"); }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)
    || !Array.isArray(decoded.data) || decoded.data.length < 1 || decoded.data.length > 10_000) {
    fail("OPENROUTER_CATALOG_SCHEMA_INVALID");
  }
  const identities = new Map();
  for (const model of decoded.data) {
    if (!model || typeof model !== "object" || Array.isArray(model)
      || typeof model.id !== "string" || model.id.length < 1 || model.id.length > 512
      || /[\u0000-\u0020\u007f]/u.test(model.id)
      || (model.name !== undefined && (typeof model.name !== "string" || model.name.length < 1
        || model.name.length > 256 || model.name.trim().length === 0 || /[\u0000-\u001f\u007f]/u.test(model.name)))) {
      fail("OPENROUTER_CATALOG_SCHEMA_INVALID");
    }
    const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0 && value <= 10_000_000;
    const nullableInteger = (value) => value === undefined || value === null || positiveInteger(value);
    const optionalInteger = (value) => value === undefined || positiveInteger(value);
    const modalitiesValid = (value) => value === undefined
      || Array.isArray(value) && value.length <= 32
        && value.every((item) => typeof item === "string" && item.length >= 1 && item.length <= 64);
    const pricingValid = model.pricing === undefined || model.pricing === null
      || typeof model.pricing === "object" && !Array.isArray(model.pricing)
        && Object.keys(model.pricing).length <= 64
        && Object.keys(model.pricing).every((key) => /^[a-z][a-z0-9._:-]{0,63}$/u.test(key))
        && Buffer.byteLength(JSON.stringify(model.pricing), "utf8") <= 8_192;
    const architectureValid = model.architecture === undefined
      || model.architecture !== null && typeof model.architecture === "object" && !Array.isArray(model.architecture)
        && modalitiesValid(model.architecture.input_modalities) && modalitiesValid(model.architecture.output_modalities)
        && (model.architecture.tokenizer === undefined || model.architecture.tokenizer === null
          || typeof model.architecture.tokenizer === "string" && model.architecture.tokenizer.length >= 1
            && model.architecture.tokenizer.length <= 128);
    const topProviderValid = model.top_provider === undefined
      || model.top_provider !== null && typeof model.top_provider === "object" && !Array.isArray(model.top_provider)
        && nullableInteger(model.top_provider.context_length) && nullableInteger(model.top_provider.max_completion_tokens)
        && (model.top_provider.is_moderated === undefined || model.top_provider.is_moderated === null
          || typeof model.top_provider.is_moderated === "boolean");
    const endpointsValid = model.endpoints === undefined || Array.isArray(model.endpoints)
      && model.endpoints.length <= 32 && model.endpoints.every((value) => typeof value === "string"
        && /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/u.test(value));
    const parametersValid = model.supported_parameters === undefined || Array.isArray(model.supported_parameters)
      && model.supported_parameters.length <= 256 && model.supported_parameters.every((value) => typeof value === "string"
        && value.length >= 1 && value.length <= 128);
    const invalidFacts = [];
    if (!optionalInteger(model.context_length)) invalidFacts.push("CONTEXT_LENGTH");
    if (!architectureValid) invalidFacts.push("ARCHITECTURE");
    if (!pricingValid) invalidFacts.push("PRICING_SHAPE");
    if (!topProviderValid) invalidFacts.push("TOP_PROVIDER");
    if (!endpointsValid) invalidFacts.push("ENDPOINTS");
    if (!parametersValid) invalidFacts.push("SUPPORTED_PARAMETERS");
    if (invalidFacts.length) fail(`OPENROUTER_ROUTE_FACT_SCHEMA_INVALID_${invalidFacts.join("_")}`);
    const prior = identities.get(model.id);
    const name = model.name ?? model.id;
    if (prior !== undefined && prior !== name) fail("OPENROUTER_CATALOG_DUPLICATE_CONFLICT");
    identities.set(model.id, name);
  }
  return { status: response.status, byteLength, modelCount: decoded.data.length };
}

function stableUuid(namespace) {
  const bytes = createHash("sha256").update(namespace, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function main() {
  phase = "target_validation";
  const { ref, urlText, caFile } = validateTarget();
  phase = "anonymous_catalog_fetch";
  const catalog = await fetchPublicCatalog();
  phase = "review_evidence_read";
  const reviewBytes = await readFile(REVIEW_EVIDENCE);
  const evidenceDigest = sha256(reviewBytes);
  phase = "certificate_read";
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-openrouter-public-catalog-onboarding" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "database_connect";
    await client.connect();
    connected = true;
    phase = "hosted_baseline_query";
    const baseline = await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select p.id from public.registry_providers p where p.provider_key='openrouter') as provider_id,
      (select m.user_id from public.memberships m join public.workspaces w on w.id=m.workspace_id and w.state='active'
        join auth.users u on u.id=m.user_id and u.email_confirmed_at is not null
        where m.state='active' and m.role='owner' order by m.user_id limit 2) as actor_id`);
    const state = baseline.rows[0];
    if (state.database_name !== "postgres" || state.database_role !== "postgres"
      || Number(String(state.server_version).split(".", 1)[0]) !== 17
      || Number(state.migration_count) !== BASELINE_COUNT || state.latest_version !== BASELINE_VERSION
      || !UUID.test(state.provider_id ?? "") || !UUID.test(state.actor_id ?? "")) {
      fail("HOSTED_REGISTRY_SOURCE_BASELINE_MISMATCH");
    }
    const ownerRows = await client.query(`select count(*)::integer as owner_count from public.memberships m
      join public.workspaces w on w.id=m.workspace_id and w.state='active'
      join auth.users u on u.id=m.user_id and u.email_confirmed_at is not null
      where m.state='active' and m.role='owner'`);
    if (Number(ownerRows.rows[0]?.owner_count) !== 1) fail("HOSTED_REVIEWER_IDENTITY_AMBIGUOUS");

    const sourceKey = "openrouter.public-route-facts";
    const sourceRevision = "v1";
    const parserRevision = "openrouter.route-facts.v1";
    const sourceScope = {
      schemaVersion: 1,
      providerKey: "openrouter",
      sourceKey,
      sourceRevision,
      request: { method: "GET", origin: "https://openrouter.ai", path: "/api/v1/models", query: null,
        authentication: "none", redirects: "rejected" },
      parserRevision,
      routeFactFields: ["id", "name", "context_length", "architecture.input_modalities",
        "architecture.output_modalities", "architecture.tokenizer", "pricing", "supported_parameters",
        "endpoints", "top_provider.context_length", "top_provider.max_completion_tokens", "top_provider.is_moderated"],
      pagination: { kind: "none" },
      facts: ["provider_reported_context", "provider_reported_modalities", "provider_reported_raw_prices",
        "provider_reported_parameters", "provider_reported_endpoint_paths"],
      excludedFacts: ["deployment_identity", "capability_approval", "tariff", "charge_rules", "terms",
        "region", "account_availability", "route_eligibility", "prompt_send_authority"],
    };
    const sourceScopeDigest = sha256(canonicalize(sourceScope));
    const manifestBody = {
      schemaVersion: 1,
      id: stableUuid(`noitra:${ref}:${sourceKey}:${sourceRevision}`),
      providerId: state.provider_id,
      sourceKey,
      revision: sourceRevision,
      approvalState: "approved",
      host: "openrouter.ai",
      paths: ["/api/v1/models"],
      credentialRole: null,
      responseSchemaRevision: parserRevision,
      coverageScopeDigest: sourceScopeDigest,
      pagination: { kind: "none" },
      requestTimeoutMs: 15_000,
      maxPages: 1,
      maxDecodedBytes: 5_242_880,
    };
    const manifest = { ...manifestBody, manifestDigest: sha256(canonicalize(manifestBody)) };
    const now = new Date();
    const slotAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0)).toISOString();

    phase = "source_registration_transaction";
    await client.query("begin");
    transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    const result = await client.query(`select private.register_registry_source_manifest_v1(
      $1::jsonb,$2::uuid,$3::text,$4::text,$5::timestamptz) as receipt`,
    [JSON.stringify(manifest), state.actor_id, "OFFICIAL_SOURCE_PUBLIC_CATALOG", evidenceDigest, slotAt]);
    const receipt = result.rows[0]?.receipt;
    if (!receipt || receipt.schemaVersion !== 1 || receipt.manifestId !== manifest.id
      || !UUID.test(receipt.syncJobId ?? "") || receipt.approvalState !== "approved"
      || typeof receipt.replayed !== "boolean") fail("REGISTRY_ONBOARDING_RECEIPT_INVALID");
    await client.query("commit");
    transactionOpen = false;
    phase = "complete";
    process.stdout.write(`${JSON.stringify({ projectRef: ref, manifestId: receipt.manifestId, syncJobId: receipt.syncJobId,
      provider: "openrouter", anonymousCatalogFetch: { status: catalog.status, byteLength: catalog.byteLength,
        returnedModelCount: catalog.modelCount }, capturedFields: ["model identity", "context limits", "modalities",
        "raw price strings", "supported parameters", "endpoint paths", "top provider metadata"],
      state: "approved_and_queued", reviewer: "active_workspace_owner", replayed: receipt.replayed,
      routeAuthorityGranted: false, userPromptOrCredentialSent: false })}\n`);
  } catch (error) {
    if (transactionOpen) { try { await client.query("rollback"); } catch { /* preserve original failure */ } }
    throw error;
  } finally { if (connected) await client.end(); }
}

main().catch((error) => {
  const text = error instanceof Error ? error.message : "OPENROUTER_SOURCE_ONBOARDING_FAILED";
  const code = typeof error?.code === "string" && /^\d{5}$/u.test(error.code) ? `${error.code}:` : "";
  const safe = /^[A-Z][A-Z0-9_]{0,100}$/u.test(text) ? text
    : /^[A-Za-z][A-Za-z0-9_.: /-]{0,180}$/u.test(text) ? text.replace(/\s+/gu, " ")
      : "OPENROUTER_SOURCE_ONBOARDING_FAILED";
  process.stderr.write(`${phase}:${code}${safe}\n`);
  process.exitCode = 1;
});
