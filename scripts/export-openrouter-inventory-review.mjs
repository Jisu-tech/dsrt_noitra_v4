import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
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
    application_name: "noitra-openrouter-inventory-review-export" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    const completed = await client.query(`select c.sync_job_id as job_id,c.scan_fence::text as scan_fence,
        c.provider_id,c.source_scope_digest,c.source_digest,m.id as manifest_id,m.source_key,m.revision,
        m.host,m.paths,m.response_schema_revision,m.manifest_digest,
        o.id as observation_id,o.verified_uri,o.captured_payload_digest,o.fetched_at,
        count(ic.id)::integer as candidate_count
      from public.registry_scan_completions c
      join public.registry_source_manifests m on m.provider_id=c.provider_id and m.approval_state='approved'
        and m.source_key in ('openrouter.public-models','openrouter.public-route-facts') and m.id=any(c.manifest_ids)
      join public.registry_observations o on o.source_manifest_id=m.id and o.provider_id=c.provider_id
        and o.scope_digest=c.source_scope_digest and o.coverage_status='complete'
      join public.registry_staging_pages sp on sp.sync_job_id=c.sync_job_id and sp.fence=c.scan_fence
        and sp.source_manifest_id=m.id and sp.observation_id=o.id
      left join public.registry_model_inventory_candidates ic on ic.sync_job_id=c.sync_job_id
        and ic.scan_fence=c.scan_fence and ic.provider_id=c.provider_id and ic.source_manifest_id=m.id
      group by c.sync_job_id,c.scan_fence,c.provider_id,c.source_scope_digest,c.source_digest,m.id,m.source_key,m.revision,
        m.host,m.paths,m.response_schema_revision,m.manifest_digest,o.id,o.verified_uri,o.captured_payload_digest,o.fetched_at
      order by c.completed_at desc limit 1`);
    if (completed.rows.length !== 1 || Number(completed.rows[0].candidate_count) < 1) throw new Error("COMPLETED_INVENTORY_SCAN_NOT_UNIQUE");
    const scan = completed.rows[0];
    const entries = await client.query(`select model_id, candidate->>'displayName' as display_name,
        candidate->>'lifecycle' as lifecycle,candidate_digest,
        candidate->'evidence' as evidence
      from public.registry_model_inventory_candidates
      where sync_job_id=$1::uuid and scan_fence=$2::bigint and provider_id=$3::uuid and source_manifest_id=$4::uuid
      order by model_id`, [scan.job_id, scan.scan_fence, scan.provider_id, scan.manifest_id]);
    if (entries.rows.length !== Number(scan.candidate_count)) throw new Error("INVENTORY_CANDIDATE_SET_CHANGED");
    const candidateRows = entries.rows.map((row) => ({ modelId: row.model_id, displayName: row.display_name,
      lifecycle: row.lifecycle, candidateDigest: row.candidate_digest, evidence: row.evidence }));
    const candidateSetDigest = createHash("sha256").update(candidateRows.map(({ candidateDigest }) => candidateDigest).join("\n")).digest("hex");
    const document = {
      schemaVersion: 1,
      reviewPurpose: "identity_inventory_only",
      authority: "candidate_only_no_route_authority",
      projectRef: ref,
      source: { providerKey: "openrouter", manifestId: scan.manifest_id, sourceKey: scan.source_key,
        revision: scan.revision, host: scan.host, paths: scan.paths, parserRevision: scan.response_schema_revision,
        manifestDigest: scan.manifest_digest, scopeDigest: scan.source_scope_digest },
      capture: { syncJobId: scan.job_id, scanFence: scan.scan_fence, sourceDigest: scan.source_digest,
        observationId: scan.observation_id, verifiedUri: scan.verified_uri,
        responseDigest: scan.captured_payload_digest, fetchedAtUtc: new Date(scan.fetched_at).toISOString() },
      inventory: { count: candidateRows.length, orderedCandidateSetDigest: candidateSetDigest, facts: ["modelId", "displayName"], entries: candidateRows },
      reviewBoundaries: ["This report does not approve model capabilities, context limits, prices, endpoints, deployments, tariffs, policy, entitlements, route eligibility, or provider sends."],
    };
    const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8");
    await mkdir(OUTPUT_DIR, { recursive: true });
    const outputPath = join(OUTPUT_DIR, `openrouter-inventory-${scan.job_id}-v2.json`);
    const file = await open(outputPath, "wx");
    try { await file.writeFile(bytes); await file.sync(); }
    finally { await file.close(); }
    process.stdout.write(`${JSON.stringify({ projectRef: ref, scanJobId: scan.job_id, candidateCount: candidateRows.length,
      candidateSetDigest, reportPath: outputPath, reportBytes: bytes.byteLength,
      routeAuthorityGranted: false, outputStoredOutsideRepository: true })}\n`);
  } finally { if (connected) await client.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : "OPENROUTER_INVENTORY_REVIEW_EXPORT_FAILED";
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[A-Z0-9_-]{1,32}$/u.test(error.code) ? error.code : undefined;
  process.stderr.write(`${message}${code ? `:${code}` : ""}\n`);
  process.exitCode = 1;
});
