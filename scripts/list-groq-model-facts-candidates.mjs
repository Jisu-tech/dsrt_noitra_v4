import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { preflightOwnerSelectedGroqRouteV1 } from "../packages/registry/src/groq-route-preflight.ts";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const PROVIDER_ID = "eb007244-6195-4b27-a85e-9c2c7b5c8744";
const LOGIN = "noitra_registry_operator_login";
const MODEL_ID = "openai/gpt-oss-20b";
const DIGEST = /^[0-9a-f]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
let stage = "configuration";
function fail(code) { throw new Error(code); }

async function main() {
  if (process.argv.length !== 2) fail("ARGUMENTS_INVALID");
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expectedRef = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.REGISTRY_OPERATOR_DATABASE_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || expectedRef !== PROJECT_REF || !urlText || !caFile) fail("OPERATOR_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${PROJECT_REF}.supabase.co` && user === LOGIN;
  const pooler = url.hostname.endsWith(".pooler.supabase.com") && user === `${LOGIN}.${PROJECT_REF}` && url.port === "5432";
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres" || !(direct || pooler)) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, query_timeout: 15_000, application_name: "noitra-groq-model-facts-review-read" });
  let connected = false;
  let readOnly = false;
  stage = "connect";
  try {
    await client.connect(); connected = true;
    stage = "operator_identity";
    const identity = await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version_num')::integer as version_num,
      has_table_privilege(current_user,'public.registry_groq_model_facts_candidates','SELECT') as candidate_read,
      has_function_privilege(current_user,'private.registry_groq_model_facts_scan_complete_v1(uuid,bigint)','EXECUTE') as scan_policy_exec,
      has_function_privilege(current_user,'private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)','EXECUTE') as route_queue_exec`);
    const id = identity.rows[0];
    if (id?.database_name !== "postgres" || ![LOGIN, `${LOGIN}.${PROJECT_REF}`].includes(id.database_role)
      || Number(id.version_num) < 170000) {
      fail("HOSTED_POSTGRES_17_OPERATOR_CONNECTION_REQUIRED");
    }
    if (id.candidate_read !== true || id.scan_policy_exec !== true || id.route_queue_exec !== true) {
      fail("GROQ_CANDIDATE_OPERATOR_GRANTS_MISSING");
    }
    stage = "read_only_transaction";
    await client.query("begin read only"); readOnly = true;
    stage = "candidate_query";
    const result = await client.query(`select c.id,c.model_id,c.candidate,c.candidate_digest,c.created_at,
      c.scan_fence::text as scan_fence,c.source_scope_digest
      from public.registry_groq_model_facts_candidates c
      where c.model_id=$1 order by c.created_at desc limit 10`, [MODEL_ID]);
    stage = "endpoint_fact_candidate_read";
    const endpointTable = await client.query("select to_regclass('public.registry_groq_endpoint_facts_candidates') is not null as present");
    const endpointCandidates = endpointTable.rows[0]?.present === true
      ? await client.query(`select c.candidate::text as candidate_text,c.candidate_digest,c.created_at,
            c.source_manifest_id::text as source_manifest_id,c.source_scope_digest
          from public.registry_groq_endpoint_facts_candidates c
          where c.provider_id=$1::uuid order by c.created_at desc limit 1`, [PROVIDER_ID])
      : { rows: [] };
    const endpointRow = endpointCandidates.rows[0];
    let endpointCandidate = null;
    if (endpointRow) {
      const candidateDigest = createHash("sha256").update(endpointRow.candidate_text, "utf8").digest("hex");
      let candidate;
      try { candidate = JSON.parse(endpointRow.candidate_text); }
      catch { fail("GROQ_ENDPOINT_FACT_CANDIDATE_INVALID"); }
      if (candidateDigest !== endpointRow.candidate_digest
        || candidate?.sourceManifestId !== endpointRow.source_manifest_id
        || candidate?.sourceScopeDigest !== endpointRow.source_scope_digest) {
        fail("GROQ_ENDPOINT_FACT_CANDIDATE_INVALID");
      }
      endpointCandidate = candidate;
    }
    stage = "selected_model_request_read";
    const queueResult = await client.query(
      "select private.list_byok_route_review_queue_v1(null,null,100) as queue",
    );
    const queue = queueResult.rows[0]?.queue;
    if (!queue || queue.schemaVersion !== 1 || !Array.isArray(queue.requests)
      || queue.requests.length > 100 || typeof queue.hasMore !== "boolean") fail("BYOK_ROUTE_QUEUE_INVALID");
    const currentRequest = queue.requests.find((request) => request?.providerKey === "groq"
      && request?.modelId === MODEL_ID && request?.credentialState === "active"
      && request?.providerVerified === true && request?.requestedCredentialEpoch === request?.currentCredentialEpoch
      && request?.accountModelLifecycle === "active");
    stage = "candidate_validation";
    const candidates = result.rows.map((row) => {
      const value = row.candidate;
      const evidence = value?.evidence?.[0];
      if (!UUID.test(row.id) || value?.providerKey !== "groq" || value?.modelId !== MODEL_ID
        || value?.disposition !== "candidate_only_no_route_authority" || value?.routeEligible !== undefined
        || !DIGEST.test(row.candidate_digest) || !DIGEST.test(row.source_scope_digest)
        || !UUID.test(evidence?.observationId ?? "") || !DIGEST.test(evidence?.responseDigest ?? "")
        || evidence?.verifiedUri !== "https://console.groq.com/docs/model/openai/gpt-oss-20b") fail("GROQ_MODEL_FACT_CANDIDATE_INVALID");
      const routePreflight = currentRequest
        ? preflightOwnerSelectedGroqRouteV1({ selectedModelId: MODEL_ID,
          accountModel: { modelId: MODEL_ID, lifecycle: currentRequest.accountModelLifecycle },
          modelFacts: value, endpointFacts: endpointCandidate,
          nowUtc: new Date().toISOString(), maxSourceAgeMs: 6 * 60 * 60 * 1000 })
        : { status: "blocked", reasons: ["CURRENT_VERIFIED_OWNER_MODEL_REQUEST_MISSING"], routeAuthorityGranted: false };
      return { candidateId: row.id, modelId: row.model_id, displayName: value.displayName,
        publicDocumentationClaims: value.publicDocumentationClaims, evidence,
        candidateDigest: row.candidate_digest, scanFence: row.scan_fence, createdAt: row.created_at,
        disposition: value.disposition, routePreflight, routeAuthority: false };
    });
    stage = "transaction_rollback";
    await client.query("rollback"); readOnly = false;
    process.stdout.write(`${JSON.stringify({ projectRef: ref, modelId: MODEL_ID, candidates, count: candidates.length,
      interpretation: "route_preflight_only_no_route_or_send_authority" })}\n`);
  } finally {
    if (readOnly) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

main().catch((error) => {
  const safeInfrastructureCodes = new Set([
    "EACCES", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN",
    "ETIMEDOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  ]);
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && (/^\d{5}$/.test(error.code) || safeInfrastructureCodes.has(error.code))
      ? error.code : "GROQ_MODEL_FACT_REVIEW_FAILED";
  process.stderr.write(`${message}:${stage}\n`);
  process.exitCode = 1;
});
