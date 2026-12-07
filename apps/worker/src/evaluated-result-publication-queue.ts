import { ExecutionAttemptStatusV1 } from "@noitra/contracts/v1";
import { bindEvaluationCandidateV1 } from "@noitra/evaluation";
import type { Pool } from "pg";
import { z } from "zod";
import { publishEvaluatedResultV1 } from "./evaluated-result-publisher.js";
import { readExecutionCandidateObjectV1 } from "./storage-broker.js";

const ClaimV1 = z.strictObject({
  schemaVersion: z.literal(1), jobId: z.uuid(), workspaceId: z.uuid(), attemptId: z.uuid(), evaluationId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), leaseUntilUtc: z.string().datetime({ offset: true }),
  attemptCount: z.number().int().min(1).max(12),
});
const SourceV1 = z.object({
  schemaVersion: z.literal(1), workspaceId: z.uuid(), attemptId: z.uuid(), runId: z.uuid(), laneId: z.uuid(),
  attemptStatus: ExecutionAttemptStatusV1, requestProof: z.unknown(), candidateManifest: z.unknown(),
});
const AttestationSourceV1 = z.strictObject({
  schemaVersion: z.literal(1), workspaceId: z.uuid(), attemptId: z.uuid(), evaluationId: z.uuid(),
  attestations: z.array(z.unknown()).max(256),
});
const RenewV1 = z.strictObject({
  schemaVersion: z.literal(1), jobId: z.uuid(), leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  leaseUntilUtc: z.string().datetime({ offset: true }),
});
const FinishV1 = z.strictObject({
  schemaVersion: z.literal(1), jobId: z.uuid(), leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  state: z.enum(["published", "withheld"]), completedAtUtc: z.string().datetime({ offset: true }),
});
const PublicationFailureCodeV1 = z.enum([
  "PUBLICATION_SOURCE_UNAVAILABLE", "PUBLICATION_SOURCE_INVALID", "PUBLICATION_CANDIDATE_UNAVAILABLE",
  "PUBLICATION_ATTESTATION_UNAVAILABLE", "PUBLICATION_REPORT_UNAVAILABLE", "PUBLICATION_DATABASE_UNAVAILABLE",
  "PUBLICATION_ACK_INVALID", "PUBLICATION_INTERNAL_ERROR",
]);
const DeferredV1 = z.strictObject({
  schemaVersion: z.literal(1), jobId: z.uuid(), leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  state: z.enum(["queued", "dead_letter"]), availableAtUtc: z.string().datetime({ offset: true }).nullable(),
  lastFailureCode: PublicationFailureCodeV1,
});

type QueueQueryV1 = (sql: string, values: readonly unknown[]) => Promise<{
  rows: Array<{ job?: unknown; lease?: unknown; source?: unknown; publication?: unknown; deferred?: unknown }>;
}>;

export type EvaluatedResultPublicationQueueResultV1 =
  | { status: "idle" }
  | { status: "published"; jobId: string; replayed: boolean }
  | { status: "withheld"; jobId: string; reasonCode: string }
  | { status: "deferred"; jobId: string; reasonCode: string; availableAtUtc: string }
  | { status: "dead_letter"; jobId: string; reasonCode: string }
  | { status: "unavailable"; reason: "CLAIM_UNAVAILABLE" | "CLAIM_ACK_INVALID" | "LEASE_LOST"
      | "SOURCE_UNAVAILABLE" | "SOURCE_INVALID" | "CANDIDATE_UNAVAILABLE" | "ATTESTATION_UNAVAILABLE"
      | "PUBLISH_UNAVAILABLE" | "FINISH_UNAVAILABLE" | "FINISH_ACK_INVALID"
      | "DEFER_UNAVAILABLE" | "DEFER_ACK_INVALID" };

/** Map internal failures to the database's bounded retry taxonomy without exposing raw details. */
export function classifyEvaluatedResultPublicationFailureV1(error: unknown): z.infer<typeof PublicationFailureCodeV1> {
  const message = error instanceof Error ? error.message : "";
  if (message === "RELEASE_PUBLICATION_ACK_INVALID") return "PUBLICATION_ACK_INVALID";
  if (["RELEASE_REPORT_SOURCE_INVALID", "RELEASE_REPORT_SOURCE_BINDING_INVALID", "RELEASE_INPUT_INVALID", "RELEASE_CANDIDATE_BINDING_INVALID",
    "RELEASE_CANDIDATE_ENCODING_INVALID"].includes(message)) return "PUBLICATION_SOURCE_INVALID";
  if (message.startsWith("RELEASE_REPORT_")) return "PUBLICATION_REPORT_UNAVAILABLE";
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : "";
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "EPIPE"].includes(code)
    || /^(08|40P01|40001|53|55P03|57P0[123])/.test(code)) return "PUBLICATION_DATABASE_UNAVAILABLE";
  return "PUBLICATION_INTERNAL_ERROR";
}

/** Claim and publish one independently evaluated answer under a lease-fenced outbox. */
export async function processOneEvaluatedResultPublicationJobV1(input: {
  pool: Pool;
  leaseSeconds: number;
  query?: QueueQueryV1;
}): Promise<EvaluatedResultPublicationQueueResultV1> {
  if (!Number.isInteger(input.leaseSeconds) || input.leaseSeconds < 15 || input.leaseSeconds > 300) {
    return { status: "unavailable", reason: "CLAIM_UNAVAILABLE" };
  }
  const query: QueueQueryV1 = input.query ?? (async (sql, values) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ job?: unknown; lease?: unknown; source?: unknown; publication?: unknown; deferred?: unknown }> };
  });

  let rawClaim: unknown;
  try {
    rawClaim = (await query("select private.claim_evaluated_result_publication_job_v1($1::integer) as job",
      [input.leaseSeconds])).rows[0]?.job;
  } catch {
    return { status: "unavailable", reason: "CLAIM_UNAVAILABLE" };
  }
  if (rawClaim === null || rawClaim === undefined) return { status: "idle" };
  const claim = ClaimV1.safeParse(rawClaim);
  if (!claim.success) return { status: "unavailable", reason: "CLAIM_ACK_INVALID" };

  let leaseLost = false;
  let renewalPending = false;
  let renewalRequest: Promise<void> | undefined;
  const renewalTimer = setInterval(() => {
    if (renewalPending || leaseLost) return;
    renewalPending = true;
    renewalRequest = query(
      "select private.renew_evaluated_result_publication_job_v1($1::uuid,$2::bigint,$3::integer) as lease",
      [claim.data.jobId, claim.data.leaseFence, input.leaseSeconds],
    ).then((result) => {
      const renewed = RenewV1.safeParse(result.rows[0]?.lease);
      if (!renewed.success || renewed.data.jobId !== claim.data.jobId
        || renewed.data.leaseFence !== claim.data.leaseFence) leaseLost = true;
    }).catch(() => { leaseLost = true; }).finally(() => { renewalPending = false; });
  }, Math.max(5_000, Math.floor(input.leaseSeconds * 1_000 / 3)));

  let outcome: { status: "published"; receipt: unknown } | { status: "withheld"; reasonCode: string } | null = null;
  let failureCode: z.infer<typeof PublicationFailureCodeV1> = "PUBLICATION_INTERNAL_ERROR";
  try {
    let sourceRaw: unknown;
    try {
      sourceRaw = (await query(
        "select private.read_evaluation_verifier_bootstrap_source_v1($1::uuid,$2::uuid) as source",
        [claim.data.workspaceId, claim.data.attemptId],
      )).rows[0]?.source;
    } catch {
      failureCode = "PUBLICATION_SOURCE_UNAVAILABLE";
      throw new Error("PUBLICATION_SOURCE_UNAVAILABLE");
    }
    const source = SourceV1.safeParse(sourceRaw);
    if (!source.success || source.data.workspaceId !== claim.data.workspaceId
      || source.data.attemptId !== claim.data.attemptId
      || source.data.attemptStatus.dispatch !== "finished"
      || source.data.attemptStatus.content !== "candidate_ready"
      || !["settled", "adjusted"].includes(source.data.attemptStatus.settlement)) {
      failureCode = "PUBLICATION_SOURCE_INVALID";
      throw new Error("PUBLICATION_SOURCE_INVALID");
    }

    let candidateBytes: Uint8Array;
    try {
      candidateBytes = await readExecutionCandidateObjectV1({ pool: input.pool,
        requestProof: source.data.requestProof, manifest: source.data.candidateManifest });
    } catch {
      failureCode = "PUBLICATION_CANDIDATE_UNAVAILABLE";
      throw new Error("PUBLICATION_CANDIDATE_UNAVAILABLE");
    }
    const candidateHandoff = bindEvaluationCandidateV1({ expectedRunId: source.data.runId,
      expectedLaneId: source.data.laneId, requestProof: source.data.requestProof,
      attemptStatus: source.data.attemptStatus, candidateManifest: source.data.candidateManifest, candidateBytes });
    if (candidateHandoff.status !== "ready_for_evaluation") {
      outcome = { status: "withheld", reasonCode: "CANDIDATE_INELIGIBLE" };
    } else {
      let attestationSourceRaw: unknown;
      try {
        attestationSourceRaw = (await query(
          "select private.read_evaluation_gate_attestations_for_publication_v1($1::uuid,$2::uuid,$3::uuid) as publication",
          [claim.data.workspaceId, claim.data.attemptId, claim.data.evaluationId],
        )).rows[0]?.publication;
      } catch {
        failureCode = "PUBLICATION_ATTESTATION_UNAVAILABLE";
        throw new Error("PUBLICATION_ATTESTATION_UNAVAILABLE");
      }
      const attestationSource = AttestationSourceV1.safeParse(attestationSourceRaw);
      if (!attestationSource.success || attestationSource.data.workspaceId !== claim.data.workspaceId
        || attestationSource.data.attemptId !== claim.data.attemptId
        || attestationSource.data.evaluationId !== claim.data.evaluationId) {
        failureCode = "PUBLICATION_ATTESTATION_UNAVAILABLE";
        throw new Error("PUBLICATION_ATTESTATION_UNAVAILABLE");
      }
      try {
        outcome = await publishEvaluatedResultV1({ pool: input.pool,
          workspaceId: claim.data.workspaceId, runId: source.data.runId, laneId: source.data.laneId,
          attemptId: claim.data.attemptId, evaluationId: claim.data.evaluationId,
          evidence: { requestProof: source.data.requestProof, candidateManifest: source.data.candidateManifest,
            candidateHandoff, attestations: attestationSource.data.attestations } });
      } catch (error) {
        failureCode = classifyEvaluatedResultPublicationFailureV1(error);
        throw new Error("PUBLICATION_PUBLISH_UNAVAILABLE");
      }
    }
  } catch {
    outcome = null;
  } finally {
    clearInterval(renewalTimer);
    await renewalRequest;
  }
  if (leaseLost) return { status: "unavailable", reason: "LEASE_LOST" };

  if (outcome) {
    let rawFinish: unknown;
    const finishBody = outcome.status === "published"
      ? { schemaVersion: 1, status: "published", receipt: outcome.receipt }
      : { schemaVersion: 1, status: "withheld", reasonCode: outcome.reasonCode };
    try {
      rawFinish = (await query(
        "select private.finish_evaluated_result_publication_job_v1($1::uuid,$2::bigint,$3::jsonb) as publication",
        [claim.data.jobId, claim.data.leaseFence, finishBody],
      )).rows[0]?.publication;
    } catch {
      return { status: "unavailable", reason: "FINISH_UNAVAILABLE" };
    }
    const finish = FinishV1.safeParse(rawFinish);
    if (!finish.success || finish.data.jobId !== claim.data.jobId || finish.data.leaseFence !== claim.data.leaseFence
      || finish.data.state !== outcome.status) return { status: "unavailable", reason: "FINISH_ACK_INVALID" };
    return outcome.status === "published"
      ? { status: "published", jobId: claim.data.jobId, replayed: (outcome.receipt as { replayed?: unknown }).replayed === true }
      : { status: "withheld", jobId: claim.data.jobId, reasonCode: outcome.reasonCode };
  }

  let rawDeferred: unknown;
  try {
    rawDeferred = (await query(
      "select private.defer_evaluated_result_publication_job_v1($1::uuid,$2::bigint,$3::text) as deferred",
      [claim.data.jobId, claim.data.leaseFence, failureCode],
    )).rows[0]?.deferred;
  } catch {
    return { status: "unavailable", reason: "DEFER_UNAVAILABLE" };
  }
  const deferred = DeferredV1.safeParse(rawDeferred);
  if (!deferred.success || deferred.data.jobId !== claim.data.jobId
    || deferred.data.leaseFence !== claim.data.leaseFence || deferred.data.lastFailureCode !== failureCode) {
    return { status: "unavailable", reason: "DEFER_ACK_INVALID" };
  }
  return deferred.data.state === "dead_letter"
    ? { status: "dead_letter", jobId: claim.data.jobId, reasonCode: deferred.data.lastFailureCode }
    : deferred.data.availableAtUtc === null
      ? { status: "unavailable", reason: "DEFER_ACK_INVALID" }
      : { status: "deferred", jobId: claim.data.jobId, reasonCode: deferred.data.lastFailureCode,
        availableAtUtc: deferred.data.availableAtUtc };
}
