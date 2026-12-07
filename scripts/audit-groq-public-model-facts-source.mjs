import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonicalize } from "../packages/admission/node_modules/json-canonicalize/dist/index.mjs";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const MANIFEST_PATH = new URL("../docs/registry-sources/groq-public-model-facts-manifest.json", import.meta.url);
const CAPTURE_PATH = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\groq-public-evidence\\gpt-oss-20b.html";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function fail(code) { throw new Error(code); }

async function main() {
  const workspaceId = process.argv[2];
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!UUID.test(workspaceId ?? "") || ref !== PROJECT_REF || confirmation !== PROJECT_REF || !urlText || !caFile) {
    fail("HOSTED_AUDIT_CONFIGURATION_REQUIRED");
  }
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${PROJECT_REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${PROJECT_REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8"));
  const { manifestDigest, ...body } = manifest;
  if (manifestDigest !== createHash("sha256").update(canonicalize(body), "utf8").digest("hex")) fail("MANIFEST_DIGEST_INVALID");
  const evidence = await readFile(CAPTURE_PATH);
  const evidenceDigest = createHash("sha256").update(evidence).digest("hex");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-source-read-only-audit" });
  try {
    await client.connect();
    const result = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as migration_head,
      exists(select 1 from public.registry_source_manifests where id=$1 and provider_id=$2
        and source_key='groq.public-model-facts' and approval_state='approved') as manifest_registered,
      exists(select 1 from public.registry_source_manifest_reviews r join public.registry_source_manifests m
        on m.id=r.source_manifest_id where r.source_manifest_id=$1 and r.decision='approved_for_capture'
        and r.evidence_digest=$3 and r.actor_id=any(coalesce((select array_agg(user_id) from public.memberships
          where workspace_id=$4 and role='owner' and state='active'),array[]::uuid[]))) as same_evidence_approved_by_workspace_owner,
      (select min(reason_code) from public.registry_source_manifest_reviews
        where source_manifest_id=$1 and evidence_digest=$3 and decision='approved_for_capture') as existing_reason_code,
      (select count(*)::integer from public.registry_sync_jobs where provider_id=$2
        and source_scope_digest=$5) as scan_job_count,
      (select count(*)::integer from public.registry_groq_model_facts_candidates where source_manifest_id=$1) as candidate_count`,
      [manifest.id, manifest.providerId, evidenceDigest, workspaceId, manifest.coverageScopeDigest]);
    const row = result.rows[0];
    process.stdout.write(`${JSON.stringify({ projectRef: PROJECT_REF, migrationHead: `${row.migration_count}/${row.migration_head}`,
      manifestRegistered: row.manifest_registered, sameEvidenceApprovedByWorkspaceOwner: row.same_evidence_approved_by_workspace_owner,
      existingReasonCode: row.existing_reason_code, scanJobCount: row.scan_job_count, candidateCount: row.candidate_count,
      noPromptOrCredentialRead: true })}\n`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^\d{5}$/.test(error.code) ? error.code : "GROQ_SOURCE_AUDIT_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
