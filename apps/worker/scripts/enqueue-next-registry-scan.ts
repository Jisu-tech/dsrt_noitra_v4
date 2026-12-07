import { readFile } from "node:fs/promises";
import pg from "pg";
import { closeDatabases, database } from "@noitra/persistence";

const { Client } = pg;

async function main(): Promise<void> {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  const expectedProjectRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (typeof projectRef !== "string" || !/^[a-z0-9]{20}$/u.test(projectRef) || expectedProjectRef !== projectRef
    || !connectionString || !caFile) throw new Error("HOSTED_TARGET_CONFIGURATION_INVALID");
  const parsed = new URL(connectionString);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || parsed.pathname !== "/postgres"
    || !(parsed.hostname === `db.${projectRef}.supabase.co`
      || parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${projectRef}`)) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-openrouter-registry-retry-enqueue" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const source = await client.query<{ provider_id: string; coverage_scope_digest: string; latest_slot: string | null }>(
      `select m.provider_id, m.coverage_scope_digest, max(j.slot_at)::text as latest_slot
       from public.registry_source_manifests m left join public.registry_sync_jobs j
         on j.provider_id=m.provider_id and j.source_scope_digest=m.coverage_scope_digest
       where m.source_key = 'openrouter.public-models' and m.approval_state = 'approved'
       group by m.provider_id,m.coverage_scope_digest order by m.provider_id limit 2`,
    );
    if (source.rows.length !== 1 || !/^[0-9a-f-]{36}$/iu.test(source.rows[0]!.provider_id)
      || !/^[0-9a-f]{64}$/u.test(source.rows[0]!.coverage_scope_digest)) throw new Error("APPROVED_SOURCE_NOT_UNIQUE");
    const now = new Date();
    // Schedule the current six-hour UTC slot when it has not been recorded yet.
    // Rounding to the *next* slot skipped a due scan when invoked just after 00/06/12/18 UTC.
    const currentSlotHour = Math.floor(now.getUTCHours() / 6) * 6;
    const minimumSlot = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), currentSlotHour));
    const afterPriorSlot = source.rows[0]!.latest_slot ? new Date(Date.parse(source.rows[0]!.latest_slot) + 6 * 60 * 60 * 1000) : minimumSlot;
    const slot = afterPriorSlot > minimumSlot ? afterPriorSlot : minimumSlot;
    const workerPool = database("worker");
    const result = await workerPool.query<{ job_id: string }>(
      `select private.enqueue_registry_sync_job($1::uuid,$2::text,$3::timestamptz,clock_timestamp()) as job_id`,
      [source.rows[0]!.provider_id, source.rows[0]!.coverage_scope_digest, slot.toISOString()],
    );
    const jobId = result.rows[0]?.job_id;
    if (!jobId || !/^[0-9a-f-]{36}$/iu.test(jobId)) throw new Error("REGISTRY_ENQUEUE_RECEIPT_INVALID");
    process.stdout.write(`${JSON.stringify({ projectRef, jobId, slotAt: slot.toISOString(), source: "approved_openrouter_manifest" })}\n`);
  } finally {
    if (connected) await client.end();
    await closeDatabases();
  }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : "REGISTRY_ENQUEUE_FAILED";
  const errorType = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name) ? error.name : "UnknownError";
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[A-Z0-9_-]{1,32}$/u.test(error.code) ? error.code : undefined;
  process.stderr.write(`${JSON.stringify({ message, errorType, ...(code ? { code } : {}) })}\n`);
  process.exitCode = 1;
});
