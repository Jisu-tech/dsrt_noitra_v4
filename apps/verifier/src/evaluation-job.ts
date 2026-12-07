import { z } from "zod";
import { verifierDatabaseQueryV1 } from "./database.js";

const LeaseFenceV1 = z.string().regex(/^[1-9][0-9]{0,18}$/).refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);
export const EvaluationVerifierJobV1 = z.strictObject({
  schemaVersion: z.literal(1),
  jobId: z.uuid(),
  workspaceId: z.uuid(),
  attemptId: z.uuid(),
  evaluationId: z.uuid(),
  candidateManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  leaseOwner: z.string().regex(/^noitra_verifier_login\.[a-z0-9]{20}$/),
  leaseFence: LeaseFenceV1,
  leaseUntilUtc: z.iso.datetime(),
});

export type EvaluationVerifierJobV1 = z.infer<typeof EvaluationVerifierJobV1>;
export type EvaluationVerifierJobQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ job?: unknown; lease?: unknown; deferred?: unknown }> }>;

const DeferredVerifierJobAckV1 = z.strictObject({
  schemaVersion: z.literal(1),
  jobId: z.uuid(),
  leaseFence: LeaseFenceV1,
  state: z.enum(["queued", "failed"]),
  availableAtUtc: z.iso.datetime().nullable(),
  lastFailureCode: z.enum(["VERIFIER_CANDIDATE_UNAVAILABLE", "VERIFIER_EVALUATION_UNAVAILABLE"]),
  attemptCount: z.number().int().min(1).max(12),
});

export type EvaluationVerifierJobDeferredV1 =
  | { status: "deferred"; jobId: string; reason: string; availableAtUtc: string }
  | { status: "failed"; jobId: string; reason: string }
  | { status: "unavailable"; reason: "DEFER_UNAVAILABLE" | "DEFER_ACK_INVALID" | "LEASE_LOST" };

export type EvaluationVerifierJobClaimResultV1 =
  | { status: "idle" }
  | { status: "unavailable"; reason: "DATABASE_UNAVAILABLE" | "CLAIM_INVALID" }
  | { status: "claimed"; job: EvaluationVerifierJobV1 };

export async function claimEvaluationVerifierJobV1(input: {
  query?: EvaluationVerifierJobQueryV1;
  leaseSeconds: number;
}): Promise<EvaluationVerifierJobClaimResultV1> {
  if (!Number.isInteger(input.leaseSeconds) || input.leaseSeconds < 15 || input.leaseSeconds > 300) {
    return { status: "unavailable", reason: "CLAIM_INVALID" };
  }
  let row: unknown;
  try {
    const result = await (input.query ?? verifierDatabaseQueryV1)(
      "select private.claim_evaluation_verifier_job_v1($1::integer) as job", [input.leaseSeconds]);
    row = result.rows[0]?.job;
  } catch {
    return { status: "unavailable", reason: "DATABASE_UNAVAILABLE" };
  }
  if (row === null || row === undefined) return { status: "idle" };
  const job = EvaluationVerifierJobV1.safeParse(row);
  if (!job.success) return { status: "unavailable", reason: "CLAIM_INVALID" };
  return { status: "claimed", job: job.data };
}

export async function renewEvaluationVerifierJobLeaseV1(input: {
  query?: EvaluationVerifierJobQueryV1;
  jobId: string;
  leaseFence: string;
  leaseSeconds: number;
}): Promise<boolean> {
  const ids = z.object({ jobId: z.uuid(), leaseFence: LeaseFenceV1 }).safeParse(input);
  if (!ids.success || !Number.isInteger(input.leaseSeconds) || input.leaseSeconds < 15 || input.leaseSeconds > 300) return false;
  try {
    const result = await (input.query ?? verifierDatabaseQueryV1)(
      "select private.renew_evaluation_verifier_job_v1($1::uuid,$2::bigint,$3::integer) as lease",
      [ids.data.jobId, ids.data.leaseFence, input.leaseSeconds]);
    const lease = z.strictObject({ schemaVersion: z.literal(1), jobId: z.uuid(), leaseFence: LeaseFenceV1,
      leaseUntilUtc: z.iso.datetime() }).safeParse(result.rows[0]?.lease);
    return lease.success && lease.data.jobId === ids.data.jobId && lease.data.leaseFence === ids.data.leaseFence;
  } catch {
    return false;
  }
}

export async function deferEvaluationVerifierJobV1(input: {
  query?: EvaluationVerifierJobQueryV1;
  jobId: string;
  leaseFence: string;
  failureCode: "VERIFIER_CANDIDATE_UNAVAILABLE" | "VERIFIER_EVALUATION_UNAVAILABLE";
}): Promise<EvaluationVerifierJobDeferredV1> {
  const identity = z.object({ jobId: z.uuid(), leaseFence: LeaseFenceV1,
    failureCode: z.enum(["VERIFIER_CANDIDATE_UNAVAILABLE", "VERIFIER_EVALUATION_UNAVAILABLE"]) }).safeParse(input);
  if (!identity.success) return { status: "unavailable", reason: "DEFER_ACK_INVALID" };
  let raw: unknown;
  try {
    const result = await (input.query ?? verifierDatabaseQueryV1)(
      "select private.defer_evaluation_verifier_job_v1($1::uuid,$2::bigint,$3::text) as deferred",
      [identity.data.jobId, identity.data.leaseFence, identity.data.failureCode]);
    raw = result.rows[0]?.deferred;
  } catch (error) {
    if (error instanceof Error && error.message.includes("EVALUATION_VERIFIER_JOB_LEASE_LOST")) {
      return { status: "unavailable", reason: "LEASE_LOST" };
    }
    return { status: "unavailable", reason: "DEFER_UNAVAILABLE" };
  }
  const ack = DeferredVerifierJobAckV1.safeParse(raw);
  if (!ack.success || ack.data.jobId !== identity.data.jobId || ack.data.leaseFence !== identity.data.leaseFence
    || ack.data.lastFailureCode !== identity.data.failureCode
    || (ack.data.state === "queued") !== (ack.data.availableAtUtc !== null)) {
    return { status: "unavailable", reason: "DEFER_ACK_INVALID" };
  }
  return ack.data.state === "failed"
    ? { status: "failed", jobId: ack.data.jobId, reason: ack.data.lastFailureCode }
    : { status: "deferred", jobId: ack.data.jobId, reason: ack.data.lastFailureCode,
        availableAtUtc: ack.data.availableAtUtc! };
}

