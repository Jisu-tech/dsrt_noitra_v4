import type { Pool } from "pg";
import { digestJson } from "@noitra/admission";
import { RegistrySourceManifestV1 } from "@noitra/contracts/v1";
import { captureRegistrySourcePagesV1, RegistrySourceCaptureErrorV1,
  parseRegistryModelInventoryCaptureV1, RegistryModelInventoryParseErrorV1,
  parseRegistryGroqModelFactsCaptureV1, supportsRegistryGroqModelFactsParserV1,
  type RegistryGroqModelFactsCandidate,
  parseRegistryGroqEndpointFactsCaptureV1,
  parseRegistryOpenRouterRouteFactsCaptureV1, RegistryOpenRouterRouteFactParseErrorV1,
  supportsRegistryModelInventoryParserV1, type RegistryCapturedSourcePageV1 } from "@noitra/registry";
import { z } from "zod";
import { stageRegistrySourceCapturePageV1 } from "./storage-broker.js";

const ScanClaimV1 = z.strictObject({
  jobId: z.uuid(), providerId: z.uuid(), sourceScopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  slotAt: z.iso.datetime({ offset: true }), leaseOwner: z.uuid(), leaseUntil: z.iso.datetime({ offset: true }),
  fence: z.string().regex(/^[1-9][0-9]{0,18}$/u), attempts: z.number().int().min(1).max(3),
});
const RenewedLeaseV1 = z.strictObject({
  schemaVersion: z.literal(1), jobId: z.uuid(), leaseOwner: z.uuid(),
  fence: z.string().regex(/^[1-9][0-9]{0,18}$/u), leaseUntilUtc: z.iso.datetime({ offset: true }),
});
const CaptureReceiptV1 = z.strictObject({ schemaVersion: z.literal(1), observationId: z.uuid(), replayed: z.boolean() });
const FinishReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), syncJobId: z.uuid(), scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  sourceDigest: z.string().regex(/^[0-9a-f]{64}$/u), manifestCount: z.number().int().min(1).max(64),
  state: z.literal("waiting_evidence"),
});
const CandidateReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), syncJobId: z.uuid(), scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  submitted: z.number().int().min(1).max(100), inserted: z.number().int().min(0).max(100),
  replayed: z.number().int().min(0).max(100),
});
const RegistryScheduleReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), slotAtUtc: z.iso.datetime({ offset: true }),
  approvedScopeCount: z.number().int().min(0).max(256),
  enqueuedCount: z.number().int().min(0).max(256),
}).refine((receipt) => receipt.enqueuedCount <= receipt.approvedScopeCount
  && new Date(receipt.slotAtUtc).getUTCMinutes() === 0
  && new Date(receipt.slotAtUtc).getUTCHours() % 6 === 0,
{ message: "REGISTRY_SCHEDULE_RECEIPT_INVALID" });

const LEASE_MS = 60_000;
// Keep row-locking candidate RPCs short enough that the lease renewal can make progress.
const CANDIDATE_BATCH_SIZE = 20;
const MAX_SCAN_PAGES = 50;
const MAX_SCAN_BYTES = 20 * 1024 * 1024;

/** Enqueue the current six-hour UTC scan slot for each approved public source scope. */
export async function enqueueDueRegistrySyncJobsV1(pool: Pool): Promise<{
  slotAtUtc: string; approvedScopeCount: number; enqueuedCount: number;
}> {
  const result = await pool.query<{ receipt: unknown }>(
    "select private.enqueue_due_registry_sync_jobs_v1() as receipt",
  );
  const parsed = RegistryScheduleReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!parsed.success) throw new Error("REGISTRY_SCAN_SCHEDULE_RECEIPT_INVALID");
  return {
    slotAtUtc: parsed.data.slotAtUtc,
    approvedScopeCount: parsed.data.approvedScopeCount,
    enqueuedCount: parsed.data.enqueuedCount,
  };
}


export async function parseAndPersistRegistryGroqModelFactsV1(input: {
  pool: Pool;
  jobId: string;
  workerId: string;
  fence: string;
  manifest: z.infer<typeof RegistrySourceManifestV1>;
  providerId: string;
  pages: Array<{ page: RegistryCapturedSourcePageV1; observationId: string }>;
}): Promise<{ candidate: RegistryGroqModelFactsCandidate; insertedCount: number }> {
  const candidate = parseRegistryGroqModelFactsCaptureV1({
    manifest: input.manifest,
    expectedProviderId: input.providerId,
    pages: input.pages.map(({ page, observationId }) => {
      const { bodyBytes, ...metadata } = page;
      return { metadata, observationId, bodyBytes };
    }),
  });
  const batch = [candidate];
  const recorded = await input.pool.query<{ receipt: unknown }>(
    "select private.record_registry_groq_model_facts_candidates_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) as receipt",
    [input.jobId, input.workerId, input.fence, JSON.stringify(batch)],
  );
  const receipt = CandidateReceiptV1.safeParse(recorded.rows[0]?.receipt);
  if (!receipt.success || receipt.data.syncJobId !== input.jobId || receipt.data.scanFence !== input.fence
    || receipt.data.submitted !== batch.length || receipt.data.inserted + receipt.data.replayed !== batch.length) {
    throw new Error("REGISTRY_GROQ_FACT_CANDIDATE_RECEIPT_INVALID");
  }
  return { candidate, insertedCount: receipt.data.inserted };
}

export async function parseAndPersistRegistryGroqEndpointFactsV1(input: {
  pool: Pool;
  jobId: string;
  workerId: string;
  fence: string;
  manifest: z.infer<typeof RegistrySourceManifestV1>;
  providerId: string;
  pages: Array<{ page: RegistryCapturedSourcePageV1; observationId: string }>;
}): Promise<{ insertedCount: number }> {
  const candidate = parseRegistryGroqEndpointFactsCaptureV1({
    manifest: input.manifest,
    expectedProviderId: input.providerId,
    pages: input.pages.map(({ page, observationId }) => {
      const { bodyBytes, ...metadata } = page;
      return { metadata, observationId, bodyBytes };
    }),
  });
  const batch = [candidate];
  const recorded = await input.pool.query<{ receipt: unknown }>(
    "select private.record_registry_groq_endpoint_facts_candidates_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) as receipt",
    [input.jobId, input.workerId, input.fence, JSON.stringify(batch)],
  );
  const receipt = CandidateReceiptV1.safeParse(recorded.rows[0]?.receipt);
  if (!receipt.success || receipt.data.syncJobId !== input.jobId || receipt.data.scanFence !== input.fence
    || receipt.data.submitted !== batch.length || receipt.data.inserted + receipt.data.replayed !== batch.length) {
    throw new Error("REGISTRY_GROQ_ENDPOINT_FACT_CANDIDATE_RECEIPT_INVALID");
  }
  return { insertedCount: receipt.data.inserted };
}

type ScanClaim = z.infer<typeof ScanClaimV1>;

type LeaseHeartbeat = {
  signal: AbortSignal;
  assertCurrent(): void;
  stop(): Promise<void>;
};

function startRegistryScanLeaseHeartbeat(input: { pool: Pool; workerId: string; claim: ScanClaim }): LeaseHeartbeat {
  const controller = new AbortController();
  let lost: unknown;
  let pending: Promise<void> | null = null;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || pending || controller.signal.aborted) return;
    pending = input.pool.query<{ lease: unknown }>(
      "select private.renew_registry_sync_job($1::uuid,$2::uuid,$3::bigint,$4::integer) as lease",
      [input.claim.jobId, input.workerId, input.claim.fence, LEASE_MS],
    ).then(({ rows }) => {
      const lease = RenewedLeaseV1.safeParse(rows[0]?.lease);
      if (!lease.success || lease.data.jobId !== input.claim.jobId || lease.data.leaseOwner !== input.workerId
        || lease.data.fence !== input.claim.fence) throw new Error("REGISTRY_SCAN_LEASE_RECEIPT_INVALID");
    }).catch((error: unknown) => {
      lost = error;
      controller.abort(error);
    }).finally(() => { pending = null; });
  }, Math.floor(LEASE_MS / 3));
  timer.unref?.();
  return {
    signal: controller.signal,
    assertCurrent() { if (lost !== undefined || controller.signal.aborted) throw new Error("REGISTRY_SCAN_LEASE_LOST"); },
    async stop() { stopped = true; clearInterval(timer); await pending; },
  };
}

/** Capture one approved public registry scan under a fenced lease, without parsing or publishing facts. */
export async function processOneRegistryScanJobV1(input: {
  pool: Pool;
  workerId: string;
  signal: AbortSignal;
}): Promise<boolean> {
  const claimed = await input.pool.query<{ job: unknown }>(
    "select private.claim_registry_sync_job($1::uuid,$2::integer) as job", [input.workerId, LEASE_MS],
  );
  const raw = claimed.rows[0]?.job;
  if (raw === null || raw === undefined) return false;
  const parsedClaim = ScanClaimV1.safeParse(raw);
  if (!parsedClaim.success || parsedClaim.data.leaseOwner !== input.workerId) throw new Error("REGISTRY_SCAN_CLAIM_INVALID");
  const claim = parsedClaim.data;
  const heartbeat = startRegistryScanLeaseHeartbeat({ pool: input.pool, workerId: input.workerId, claim });
  let operation = "read_manifests";
  try {
    if (input.signal.aborted) throw new Error("REGISTRY_SCAN_SHUTDOWN_REQUESTED");
    const manifestResult = await input.pool.query<{ manifests: unknown }>(
      "select private.read_registry_scan_manifests($1::uuid,$2::uuid,$3::bigint) as manifests",
      [claim.jobId, input.workerId, claim.fence],
    );
    const rawManifests = manifestResult.rows[0]?.manifests;
    const manifestsParsed = z.array(RegistrySourceManifestV1).min(1).max(64).safeParse(rawManifests);
    if (!manifestsParsed.success) throw new Error("REGISTRY_SCAN_MANIFESTS_INVALID");
    const manifests = manifestsParsed.data;
    if (manifests.some((manifest) => manifest.providerId !== claim.providerId
      || manifest.coverageScopeDigest !== claim.sourceScopeDigest || manifest.approvalState !== "approved")) {
      throw new Error("REGISTRY_SCAN_MANIFEST_BINDING_INVALID");
    }
    if (manifests.some((manifest) => manifest.credentialRole !== null)) {
      throw new Error("REGISTRY_SCAN_CREDENTIAL_SOURCE_UNSUPPORTED");
    }

    const pages: RegistryCapturedSourcePageV1[] = [];
    let totalBytes = 0;
    for (const manifest of manifests) {
      operation = "fetch_source_pages";
      heartbeat.assertCurrent();
      if (input.signal.aborted) throw new Error("REGISTRY_SCAN_SHUTDOWN_REQUESTED");
      const remainingPages = MAX_SCAN_PAGES - pages.length;
      const remainingBytes = MAX_SCAN_BYTES - totalBytes;
      if (remainingPages < 1 || remainingBytes < 1) throw new Error("REGISTRY_SCAN_TOTAL_LIMIT_EXCEEDED");
      const fetchWithLease: typeof fetch = (resource, init) => {
        const leaseSignal = heartbeat.signal;
        const signals = [leaseSignal, input.signal, ...(init?.signal ? [init.signal] : [])];
        const signal = AbortSignal.any(signals);
        return fetch(resource, { ...init, signal });
      };
      const captured = await captureRegistrySourcePagesV1({ manifest, fetchImpl: fetchWithLease,
        maxPages: Math.min(remainingPages, manifest.maxPages), maxTotalBytes: remainingBytes });
      const captureBytes = captured.reduce((sum, page) => sum + page.decodedByteLength, 0);
      if (captured.length === 0 || pages.length + captured.length > MAX_SCAN_PAGES
        || totalBytes + captureBytes > MAX_SCAN_BYTES) throw new Error("REGISTRY_SCAN_TOTAL_LIMIT_EXCEEDED");
      pages.push(...captured);
      totalBytes += captureBytes;
    }
    if (pages.length === 0) throw new Error("REGISTRY_SCAN_CAPTURE_EMPTY");
    const persistedPages: Array<{ page: RegistryCapturedSourcePageV1; observationId: string }> = [];

    const coverageDigest = digestJson({ schemaVersion: 1, providerId: claim.providerId,
      sourceScopeDigest: claim.sourceScopeDigest,
      manifests: manifests.map((manifest) => manifest.id).sort(),
      pages: pages.map(({ providerId, sourceManifestId, sourceKey, sourceScopeDigest, pageIndex, verifiedUri,
        requestCursorDigest, responseDigest, nextCursorDigest, responseSchemaRevision, fetchedAtUtc, decodedByteLength }) => ({
        providerId, sourceManifestId, sourceKey, sourceScopeDigest, pageIndex, verifiedUri, requestCursorDigest,
        responseDigest, nextCursorDigest, responseSchemaRevision, fetchedAtUtc, decodedByteLength,
      })) });

    for (let index = 0; index < pages.length; index += 1) {
      operation = "stage_capture_page";
      heartbeat.assertCurrent();
      if (input.signal.aborted) throw new Error("REGISTRY_SCAN_SHUTDOWN_REQUESTED");
      const page = pages[index]!;
      const staged = await stageRegistrySourceCapturePageV1({ pool: input.pool, scanJobId: claim.jobId,
        leaseFence: claim.fence, page });
      heartbeat.assertCurrent();
      const complete = index === pages.length - 1;
      const { bodyBytes: _bodyBytes, ...metadata } = page;
      const storedPage = { ...metadata, storageBucket: staged.bucket, storageObjectKey: staged.objectKey,
        complete, coverageDigest: complete ? coverageDigest : null };
      operation = "record_capture_page";
      const recorded = await input.pool.query<{ receipt: unknown }>(
        "select private.record_registry_capture_page_v2($1::uuid,$2::uuid,$3::bigint,$4::jsonb) as receipt",
        [claim.jobId, input.workerId, claim.fence, JSON.stringify(storedPage)],
      );
      const receipt = CaptureReceiptV1.safeParse(recorded.rows[0]?.receipt);
      if (!receipt.success) throw new Error("REGISTRY_SCAN_CAPTURE_RECEIPT_INVALID");
      persistedPages.push({ page, observationId: receipt.data.observationId });
    }
    heartbeat.assertCurrent();

    let candidateCount = 0;
    let routeFactCandidateCount = 0;
    let groqModelFactsCandidateCount = 0;
    let groqEndpointFactsCandidateCount = 0;
    for (const manifest of manifests) {
      const sourcePages = persistedPages.filter(({ page }) => page.sourceManifestId === manifest.id);
      if (supportsRegistryGroqModelFactsParserV1(manifest.responseSchemaRevision)) {
        operation = "parse_groq_model_facts_candidates";
        heartbeat.assertCurrent();
        if (input.signal.aborted) throw new Error("REGISTRY_SCAN_SHUTDOWN_REQUESTED");
        const result = await parseAndPersistRegistryGroqModelFactsV1({
          pool: input.pool, jobId: claim.jobId, workerId: input.workerId, fence: claim.fence,
          manifest, providerId: claim.providerId, pages: sourcePages,
        });
        groqModelFactsCandidateCount += result.insertedCount;
        continue;
      }
      if (manifest.sourceKey === "groq.public-api-reference"
        && manifest.responseSchemaRevision === "groq.api-reference.html.v1") {
        operation = "parse_groq_endpoint_facts_candidates";
        heartbeat.assertCurrent();
        if (input.signal.aborted) throw new Error("REGISTRY_SCAN_SHUTDOWN_REQUESTED");
        const result = await parseAndPersistRegistryGroqEndpointFactsV1({
          pool: input.pool, jobId: claim.jobId, workerId: input.workerId, fence: claim.fence,
          manifest, providerId: claim.providerId, pages: sourcePages,
        });
        groqEndpointFactsCandidateCount += result.insertedCount;
        continue;
      }
      operation = "parse_inventory_candidates";
      if (!supportsRegistryModelInventoryParserV1(manifest.responseSchemaRevision)) continue;
      let candidates;
      try {
        candidates = parseRegistryModelInventoryCaptureV1({
          manifest,
          expectedProviderId: claim.providerId,
          pages: sourcePages.map(({ page, observationId }) => {
            const { bodyBytes, ...metadata } = page;
            return { metadata, observationId, bodyBytes };
          }),
        });
      } catch (error) {
        if (error instanceof RegistryModelInventoryParseErrorV1 && error.code === "MODEL_INVENTORY_EMPTY") continue;
        throw error;
      }
      for (let offset = 0; offset < candidates.length; offset += CANDIDATE_BATCH_SIZE) {
        operation = "record_inventory_candidates";
        heartbeat.assertCurrent();
        if (input.signal.aborted) throw new Error("REGISTRY_SCAN_SHUTDOWN_REQUESTED");
        const batch = candidates.slice(offset, offset + CANDIDATE_BATCH_SIZE);
        const recorded = await input.pool.query<{ receipt: unknown }>(
          "select private.record_registry_model_inventory_candidates_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) as receipt",
          [claim.jobId, input.workerId, claim.fence, JSON.stringify(batch)],
        );
        const receipt = CandidateReceiptV1.safeParse(recorded.rows[0]?.receipt);
        if (!receipt.success || receipt.data.syncJobId !== claim.jobId || receipt.data.scanFence !== claim.fence
          || receipt.data.submitted !== batch.length || receipt.data.inserted + receipt.data.replayed !== batch.length) {
          throw new Error("REGISTRY_CANDIDATE_RECEIPT_INVALID");
        }
        candidateCount += receipt.data.inserted;
      }

      if (manifest.sourceKey === "openrouter.public-route-facts"
        && manifest.responseSchemaRevision === "openrouter.route-facts.v1") {
        operation = "parse_openrouter_route_fact_candidates";
        let routeFactCandidates;
        try {
          routeFactCandidates = parseRegistryOpenRouterRouteFactsCaptureV1({
            manifest,
            expectedProviderId: claim.providerId,
            pages: sourcePages.map(({ page, observationId }) => {
              const { bodyBytes, ...metadata } = page;
              return { metadata, observationId, bodyBytes };
            }),
          });
        } catch (error) {
          if (error instanceof RegistryOpenRouterRouteFactParseErrorV1
            && error.code === "MODEL_INVENTORY_EMPTY") continue;
          throw error;
        }
        for (let offset = 0; offset < routeFactCandidates.length; offset += CANDIDATE_BATCH_SIZE) {
          operation = "record_openrouter_route_fact_candidates";
          heartbeat.assertCurrent();
          if (input.signal.aborted) throw new Error("REGISTRY_SCAN_SHUTDOWN_REQUESTED");
          const batch = routeFactCandidates.slice(offset, offset + CANDIDATE_BATCH_SIZE);
          const recorded = await input.pool.query<{ receipt: unknown }>(
            "select private.record_registry_openrouter_route_fact_candidates_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) as receipt",
            [claim.jobId, input.workerId, claim.fence, JSON.stringify(batch)],
          );
          const receipt = CandidateReceiptV1.safeParse(recorded.rows[0]?.receipt);
          if (!receipt.success || receipt.data.syncJobId !== claim.jobId || receipt.data.scanFence !== claim.fence
            || receipt.data.submitted !== batch.length || receipt.data.inserted + receipt.data.replayed !== batch.length) {
            throw new Error("REGISTRY_ROUTE_FACT_RECEIPT_INVALID");
          }
          routeFactCandidateCount += receipt.data.inserted;
        }
      }
    }
    heartbeat.assertCurrent();
    operation = "finish_scan_capture";
    const finished = await input.pool.query<{ receipt: unknown }>(
      "select private.finish_registry_sync_capture_v1($1::uuid,$2::uuid,$3::bigint) as receipt",
      [claim.jobId, input.workerId, claim.fence],
    );
    const finish = FinishReceiptV1.safeParse(finished.rows[0]?.receipt);
    if (!finish.success || finish.data.syncJobId !== claim.jobId || finish.data.scanFence !== claim.fence
      || finish.data.manifestCount !== manifests.length) throw new Error("REGISTRY_SCAN_FINISH_RECEIPT_INVALID");
    console.info(JSON.stringify({ level: "info", event: "registry_scan_captured", syncJobId: claim.jobId,
      attempt: claim.attempts, manifestCount: manifests.length, pageCount: pages.length,
      byteCount: totalBytes, modelCandidateCount: candidateCount, sourceDigest: finish.data.sourceDigest,
      routeFactCandidateCount, groqModelFactsCandidateCount,
      groqEndpointFactsCandidateCount,
      publicationState: finish.data.state }));
    return true;
  } catch (error) {
    if (!heartbeat.signal.aborted && !input.signal.aborted) {
      const reasonCode = stableRegistryScanFailure(error);
      const retryDelayMs = claim.attempts < 3 ? Math.min(60_000, 5_000 * 2 ** (claim.attempts - 1)) : 0;
      try {
        await input.pool.query(
          "select private.fail_registry_sync_job($1::uuid,$2::uuid,$3::bigint,$4::text,$5::integer)",
          [claim.jobId, input.workerId, claim.fence, reasonCode, retryDelayMs],
        );
      } catch (failError) {
        if (stableRegistryScanFailure(failError) !== "LEASE_LOST") throw failError;
      }
    }
    console.error(JSON.stringify({ level: "error", event: "registry_scan_attempt_unavailable",
      syncJobId: claim.jobId, attempt: claim.attempts, code: stableRegistryScanFailure(error),
      operation,
      errorType: error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name) ? error.name : "UnknownError",
      ...(safeErrorCode(error) ? { errorCode: safeErrorCode(error) } : {}),
      ...(safeFailureCauseCode(error) ? { causeCode: safeFailureCauseCode(error) } : {}) }));
    return true;
  } finally {
    await heartbeat.stop();
  }
}

function safeFailureCauseCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("cause" in error)) return undefined;
  const cause = (error as { cause?: unknown }).cause;
  if (!cause || typeof cause !== "object" || !("code" in cause)) return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Z0-9_-]{1,32}$/u.test(code) ? code : undefined;
}

function safeErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[0-9A-Z_-]{1,32}$/u.test(code) ? code : undefined;
}

function stableRegistryScanFailure(error: unknown): string {
  if (error instanceof RegistrySourceCaptureErrorV1) return error.code;
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,63}$/u.test(message) ? message : "REGISTRY_SCAN_WORKER_ERROR";
}
