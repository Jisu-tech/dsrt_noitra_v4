import type { Pool } from "pg";
import { z } from "zod";

const ClaimV1 = z.strictObject({
  schemaVersion: z.literal(1), publicationJobId: z.uuid(), syncJobId: z.uuid(),
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u), publisherId: z.uuid(),
  leaseUntilUtc: z.iso.datetime(), fence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  attempt: z.number().int().min(1).max(3),
});
const RenewedV1 = z.strictObject({
  schemaVersion: z.literal(1), publicationJobId: z.uuid(), publisherId: z.uuid(),
  leaseUntilUtc: z.iso.datetime(), fence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
});
const ReviewV1 = z.strictObject({
  schemaVersion: z.literal(1), publicationJobId: z.uuid(), syncJobId: z.uuid(),
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u), sourceDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  catalogKey: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/u), expectedVersion: z.number().int().nonnegative(),
  revision: z.string().min(1).max(128), expiresAt: z.iso.datetime(), policyRevisionId: z.uuid(),
  partitionIds: z.array(z.uuid()).min(1).max(128), evidenceDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  decisionDigest: z.string().regex(/^[0-9a-f]{64}$/u),
});
const PublishedV1 = z.strictObject({
  schemaVersion: z.literal(1), publicationJobId: z.uuid(), syncJobId: z.uuid(),
  scanFence: z.string().regex(/^[1-9][0-9]{0,18}$/u), snapshotId: z.uuid(),
  snapshotDigest: z.string().regex(/^[0-9a-f]{64}$/u), catalogKey: z.string().min(1), version: z.number().int().positive(),
});

const DEFAULT_LEASE_MS = 60_000;

type Claim = z.infer<typeof ClaimV1>;
type Heartbeat = { signal: AbortSignal; stop(): Promise<void> };

function startHeartbeat(pool: Pool, claim: Claim): Heartbeat {
  const controller = new AbortController();
  let pending: Promise<void> | null = null;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || pending || controller.signal.aborted) return;
    pending = pool.query<{ lease: unknown }>(
      "select private.renew_registry_publication_job_v1($1::uuid,$2::uuid,$3::bigint,$4::integer) as lease",
      [claim.publicationJobId, claim.publisherId, claim.fence, DEFAULT_LEASE_MS],
    ).then(({ rows }) => {
      const renewed = RenewedV1.safeParse(rows[0]?.lease);
      if (!renewed.success || renewed.data.publicationJobId !== claim.publicationJobId
        || renewed.data.publisherId !== claim.publisherId || renewed.data.fence !== claim.fence) {
        throw new Error("REGISTRY_PUBLICATION_LEASE_RECEIPT_INVALID");
      }
    }).catch((error: unknown) => controller.abort(error)).finally(() => { pending = null; });
  }, Math.floor(DEFAULT_LEASE_MS / 3));
  timer.unref?.();
  return { signal: controller.signal, async stop() { stopped = true; clearInterval(timer); await pending; } };
}

/** Publish only the exact partition set and parameters pinned by an operator review. */
export async function processOneRegistryPublicationJobV1(input: {
  pool: Pool; publisherId: string; signal: AbortSignal;
}): Promise<boolean> {
  const claimed = await input.pool.query<{ job: unknown }>(
    "select private.claim_registry_publication_job_v1($1::uuid,$2::integer) as job",
    [input.publisherId, DEFAULT_LEASE_MS],
  );
  const rawClaim = claimed.rows[0]?.job;
  if (rawClaim === null || rawClaim === undefined) return false;
  const parsed = ClaimV1.safeParse(rawClaim);
  if (!parsed.success || parsed.data.publisherId !== input.publisherId) throw new Error("REGISTRY_PUBLICATION_CLAIM_INVALID");
  const claim = parsed.data;
  const heartbeat = startHeartbeat(input.pool, claim);
  try {
    if (input.signal.aborted) throw new Error("REGISTRY_PUBLICATION_SHUTDOWN_REQUESTED");
    if (heartbeat.signal.aborted) throw new Error("REGISTRY_PUBLICATION_LEASE_LOST");
    const read = await input.pool.query<{ review: unknown }>(
      "select private.read_registry_publication_review_v1($1::uuid,$2::uuid,$3::bigint) as review",
      [claim.publicationJobId, claim.publisherId, claim.fence],
    );
    const reviewResult = ReviewV1.safeParse(read.rows[0]?.review);
    if (!reviewResult.success || reviewResult.data.publicationJobId !== claim.publicationJobId
      || reviewResult.data.syncJobId !== claim.syncJobId || reviewResult.data.scanFence !== claim.scanFence) {
      throw new Error("REGISTRY_PUBLICATION_REVIEW_RECEIPT_INVALID");
    }
    const review = reviewResult.data;
    if (input.signal.aborted || heartbeat.signal.aborted) throw new Error("REGISTRY_PUBLICATION_LEASE_LOST");
    const published = await input.pool.query<{ receipt: unknown }>(
      `select private.publish_registry_capture_catalog_v1(
        $1::uuid,$2::uuid,$3::bigint,$4::text,$5::bigint,$6::text,$7::timestamptz,$8::uuid,$9::uuid[]
      ) as receipt`,
      [claim.publicationJobId, claim.publisherId, claim.fence, review.catalogKey, review.expectedVersion,
        review.revision, review.expiresAt, review.policyRevisionId, review.partitionIds],
    );
    const receipt = PublishedV1.safeParse(published.rows[0]?.receipt);
    if (!receipt.success || receipt.data.publicationJobId !== claim.publicationJobId
      || receipt.data.syncJobId !== claim.syncJobId || receipt.data.scanFence !== claim.scanFence
      || receipt.data.catalogKey !== review.catalogKey || receipt.data.version !== review.expectedVersion + 1) {
      throw new Error("REGISTRY_PUBLICATION_RECEIPT_INVALID");
    }
    console.info(JSON.stringify({ level: "info", event: "registry_catalog_published",
      publicationJobId: claim.publicationJobId, syncJobId: claim.syncJobId,
      snapshotId: receipt.data.snapshotId, snapshotDigest: receipt.data.snapshotDigest,
      catalogVersion: receipt.data.version, attempt: claim.attempt }));
    return true;
  } catch (error) {
    if (!input.signal.aborted && !heartbeat.signal.aborted && stablePublicationFailure(error) !== "LEASE_LOST") {
      const errorCode = stablePublicationFailure(error);
      const retryDelayMs = claim.attempt < 3 ? Math.min(60_000, 5_000 * 2 ** (claim.attempt - 1)) : 0;
      try {
        await input.pool.query(
          "select private.fail_registry_publication_job_v1($1::uuid,$2::uuid,$3::bigint,$4::text,$5::integer)",
          [claim.publicationJobId, claim.publisherId, claim.fence, errorCode, retryDelayMs],
        );
      } catch (failureError) {
        if (stablePublicationFailure(failureError) !== "LEASE_LOST") throw failureError;
      }
    }
    console.error(JSON.stringify({ level: "error", event: "registry_publication_attempt_unavailable",
      publicationJobId: claim.publicationJobId, attempt: claim.attempt, code: stablePublicationFailure(error) }));
    return true;
  } finally {
    await heartbeat.stop();
  }
}

function stablePublicationFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,63}$/u.test(message) ? message : "REGISTRY_PUBLICATION_WORKER_ERROR";
}
