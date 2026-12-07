import type { Pool } from "pg";
import { z } from "zod";
import { bootstrapEvaluationVerifierJobV1 } from "./evaluation-verifier-bootstrap.js";

const ClaimAckV1 = z.strictObject({
  schemaVersion: z.literal(1),
  jobId: z.uuid(),
  workspaceId: z.uuid(),
  attemptId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  leaseUntilUtc: z.string().datetime({ offset: true }),
  attemptCount: z.number().int().min(1).max(2_147_483_647),
});

const DeferredAckV1 = z.strictObject({
  schemaVersion: z.literal(1),
  jobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  state: z.enum(["queued", "dead_letter"]),
  availableAtUtc: z.string().datetime({ offset: true }).nullable(),
  lastFailureCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
});
const RenewAckV1 = z.strictObject({
  schemaVersion: z.literal(1),
  jobId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  leaseUntilUtc: z.string().datetime({ offset: true }),
});

export type EvaluationVerifierBootstrapQueueResultV1 =
  | { status: "idle" }
  | { status: "queued"; jobId: string; evaluationId: string; replayed: boolean }
  | { status: "deferred"; jobId: string; reason: string; availableAtUtc: string }
  | { status: "dead_letter"; jobId: string; reason: string }
  | { status: "unavailable"; reason: "CLAIM_UNAVAILABLE" | "CLAIM_ACK_INVALID" | "LEASE_LOST" | "DEFER_UNAVAILABLE" | "DEFER_ACK_INVALID" };

type QueueQueryV1 = (sql: string, values: readonly unknown[]) => Promise<{
  rows: Array<{ job?: unknown; lease?: unknown; deferred?: unknown }>;
}>;

/** Claim and process one durable bootstrap item. Expired leases are reclaimed by SQL. */
export async function processOneEvaluationVerifierBootstrapJobV1(input: {
  pool: Pool;
  leaseSeconds: number;
  query?: QueueQueryV1;
  bootstrap?: typeof bootstrapEvaluationVerifierJobV1;
}): Promise<EvaluationVerifierBootstrapQueueResultV1> {
  if (!Number.isInteger(input.leaseSeconds) || input.leaseSeconds < 15 || input.leaseSeconds > 300) {
    return { status: "unavailable", reason: "CLAIM_UNAVAILABLE" };
  }
  const query: QueueQueryV1 = input.query ?? (async (sql, values) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ job?: unknown; lease?: unknown; deferred?: unknown }> };
  });

  let rawClaim: unknown;
  try {
    const result = await query(
      "select private.claim_evaluation_verifier_bootstrap_job_v1($1::integer) as job",
      [input.leaseSeconds],
    );
    rawClaim = result.rows[0]?.job;
  } catch {
    return { status: "unavailable", reason: "CLAIM_UNAVAILABLE" };
  }
  if (rawClaim === null || rawClaim === undefined) return { status: "idle" };
  const claim = ClaimAckV1.safeParse(rawClaim);
  if (!claim.success) return { status: "unavailable", reason: "CLAIM_ACK_INVALID" };

  let leaseLost = false;
  let renewalPending = false;
  let renewalRequest: Promise<void> | undefined;
  const renewalTimer = setInterval(() => {
    if (renewalPending || leaseLost) return;
    renewalPending = true;
    renewalRequest = query(
      "select private.renew_evaluation_verifier_bootstrap_job_v1($1::uuid,$2::bigint,$3::integer) as lease",
      [claim.data.jobId, claim.data.leaseFence, input.leaseSeconds],
    ).then((result) => {
      const renewed = RenewAckV1.safeParse(result.rows[0]?.lease);
      if (!renewed.success || renewed.data.jobId !== claim.data.jobId
        || renewed.data.leaseFence !== claim.data.leaseFence) leaseLost = true;
    }).catch(() => {
      leaseLost = true;
    }).finally(() => {
      renewalPending = false;
    });
  }, Math.max(5_000, Math.floor(input.leaseSeconds * 1_000 / 3)));

  let bootstrapped: Awaited<ReturnType<typeof bootstrapEvaluationVerifierJobV1>>;
  try {
    bootstrapped = await (input.bootstrap ?? bootstrapEvaluationVerifierJobV1)({
      pool: input.pool,
      bootstrapJobId: claim.data.jobId,
      leaseFence: claim.data.leaseFence,
      workspaceId: claim.data.workspaceId,
      attemptId: claim.data.attemptId,
    });
  } catch {
    bootstrapped = { status: "unavailable", reason: "PERSISTENCE_UNAVAILABLE" };
  } finally {
    clearInterval(renewalTimer);
    await renewalRequest;
  }
  if (bootstrapped.status === "queued") {
    return { status: "queued", jobId: bootstrapped.jobId,
      evaluationId: bootstrapped.evaluationId, replayed: bootstrapped.replayed };
  }
  if (leaseLost) return { status: "unavailable", reason: "LEASE_LOST" };

  let rawDeferred: unknown;
  try {
    const result = await query(
      "select private.defer_evaluation_verifier_bootstrap_job_v1($1::uuid,$2::bigint,$3::text) as deferred",
      [claim.data.jobId, claim.data.leaseFence, toFailureCode(bootstrapped.reason)],
    );
    rawDeferred = result.rows[0]?.deferred;
  } catch {
    return { status: "unavailable", reason: "DEFER_UNAVAILABLE" };
  }
  const deferred = DeferredAckV1.safeParse(rawDeferred);
  if (!deferred.success || deferred.data.jobId !== claim.data.jobId
    || deferred.data.leaseFence !== claim.data.leaseFence) {
    return { status: "unavailable", reason: "DEFER_ACK_INVALID" };
  }
  if (deferred.data.state === "dead_letter") {
    if (deferred.data.availableAtUtc !== null) return { status: "unavailable", reason: "DEFER_ACK_INVALID" };
    return { status: "dead_letter", jobId: deferred.data.jobId, reason: deferred.data.lastFailureCode };
  }
  if (deferred.data.availableAtUtc === null) return { status: "unavailable", reason: "DEFER_ACK_INVALID" };
  return { status: "deferred", jobId: deferred.data.jobId,
    reason: deferred.data.lastFailureCode, availableAtUtc: deferred.data.availableAtUtc };
}

function toFailureCode(reason: string): string {
  const allowed = new Set([
    "SOURCE_UNAVAILABLE", "SOURCE_INVALID", "CANDIDATE_UNAVAILABLE", "POLICY_UNAVAILABLE",
    "POLICY_INVALID", "SEED_UNAVAILABLE", "PERSISTENCE_UNAVAILABLE", "ACK_INVALID",
  ]);
  return allowed.has(reason) ? `BOOTSTRAP_${reason}` : "BOOTSTRAP_PERSISTENCE_UNAVAILABLE";
}
