import { createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const OUTPUT_DIR = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\review";

async function main() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== REF || !connectionString || !caFile) throw new Error("HOSTED_TARGET_CONFIGURATION_INVALID");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432")) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-openrouter-route-fact-review-export" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    const scans = await client.query(`select c.sync_job_id as job_id,c.scan_fence::text as scan_fence,c.provider_id,
        c.source_scope_digest,c.source_digest,m.id as manifest_id,m.manifest_digest,
        o.id as observation_id,o.verified_uri,o.captured_payload_digest,o.fetched_at,
        count(r.id)::integer as candidate_count
      from public.registry_scan_completions c
      join public.registry_source_manifests m on m.provider_id=c.provider_id and m.approval_state='approved'
        and m.source_key='openrouter.public-route-facts' and m.response_schema_revision='openrouter.route-facts.v1'
        and m.id=any(c.manifest_ids)
      join public.registry_observations o on o.source_manifest_id=m.id and o.provider_id=c.provider_id
        and o.scope_digest=c.source_scope_digest and o.coverage_status='complete'
      join public.registry_staging_pages sp on sp.sync_job_id=c.sync_job_id and sp.fence=c.scan_fence
        and sp.source_manifest_id=m.id and sp.observation_id=o.id
      left join public.registry_openrouter_route_fact_candidates r on r.sync_job_id=c.sync_job_id
        and r.scan_fence=c.scan_fence and r.provider_id=c.provider_id and r.source_manifest_id=m.id
      group by c.sync_job_id,c.scan_fence,c.provider_id,c.source_scope_digest,c.source_digest,m.id,m.manifest_digest,
        o.id,o.verified_uri,o.captured_payload_digest,o.fetched_at order by c.completed_at desc limit 2`);
    if (scans.rows.length !== 1 || Number(scans.rows[0].candidate_count) < 1) throw new Error("COMPLETED_ROUTE_FACT_SCAN_NOT_UNIQUE");
    const scan = scans.rows[0];
    const result = await client.query(`select model_id,candidate,candidate_digest from public.registry_openrouter_route_fact_candidates
      where sync_job_id=$1::uuid and scan_fence=$2::bigint and provider_id=$3::uuid and source_manifest_id=$4::uuid
      order by model_id`, [scan.job_id, scan.scan_fence, scan.provider_id, scan.manifest_id]);
    if (result.rows.length !== Number(scan.candidate_count)) throw new Error("ROUTE_FACT_CANDIDATE_SET_CHANGED");
    const entries = result.rows.map((row) => ({ modelId: row.model_id, candidateDigest: row.candidate_digest,
      facts: row.candidate.facts, evidence: row.candidate.evidence }));
    const setDigest = createHash("sha256").update(entries.map((entry) => entry.candidateDigest).join("\n")).digest("hex");
    const document = {
      schemaVersion: 1,
      reviewPurpose: "source_fact_review_only",
      authority: "candidate_only_no_route_authority",
      projectRef: ref,
      source: { provider: "openrouter", manifestId: scan.manifest_id, manifestDigest: scan.manifest_digest,
        sourceKey: "openrouter.public-route-facts", parserRevision: "openrouter.route-facts.v1",
        scopeDigest: scan.source_scope_digest },
      capture: { syncJobId: scan.job_id, scanFence: scan.scan_fence, sourceDigest: scan.source_digest,
        observationId: scan.observation_id, verifiedUri: scan.verified_uri, responseDigest: scan.captured_payload_digest,
        fetchedAtUtc: new Date(scan.fetched_at).toISOString() },
      inventory: { count: entries.length, orderedCandidateSetDigest: setDigest, entries },
      reviewBoundaries: ["Source claims only; not proof of account availability, accepted endpoint/model combinations, tokenizer compatibility, data policy, current commercial terms, tariff units, entitlements, route eligibility, or send permission."],
    };
    const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8");
    await mkdir(OUTPUT_DIR, { recursive: true });
    const outputPath = join(OUTPUT_DIR, `openrouter-route-facts-${scan.job_id}-v1.json`);
    const file = await open(outputPath, "wx");
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, scanJobId: scan.job_id, candidateCount: entries.length,
      candidateSetDigest: setDigest, reportPath: outputPath, reportBytes: bytes.byteLength,
      routeAuthorityGranted: false, outputStoredOutsideRepository: true })}\n`);
  } finally { if (connected) await client.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : "OPENROUTER_ROUTE_FACT_REVIEW_EXPORT_FAILED";
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[A-Z0-9_-]{1,32}$/u.test(error.code) ? error.code : undefined;
  process.stderr.write(`${message}${code ? `:${code}` : ""}\n`);
  process.exitCode = 1;
});
