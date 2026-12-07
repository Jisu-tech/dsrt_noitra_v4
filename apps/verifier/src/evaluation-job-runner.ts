import { loadAuthorizedEvaluationCandidateV1 } from "./evaluation-candidate-read.js";
import type { EvaluationCandidateReadResultV1 } from "./evaluation-candidate-read.js";
import { evaluateAuthorizedCandidateDeterministicallyV1 } from "./evaluation-deterministic-runner.js";
import type { EvaluationDeterministicRunResultV1 } from "./evaluation-deterministic-runner.js";
import { claimEvaluationVerifierJobV1, deferEvaluationVerifierJobV1, renewEvaluationVerifierJobLeaseV1 } from "./evaluation-job.js";
import type { EvaluationVerifierJobV1 } from "./evaluation-job.js";
import { verifierDatabaseQueryV1 } from "./database.js";
import { createSupabaseVaultEvaluationVerifierSecretResolverV1 } from "./evaluation-verifier-vault.js";
import { signAndPersistEvaluationAssessmentV1 } from "./evaluation-verifier-signing.js";
import type { SignAndPersistEvaluationAssessmentResultV1 } from "./evaluation-verifier-signing.js";

type Candidate = Extract<EvaluationCandidateReadResultV1, { ok: true }>;
type Evaluated = Extract<EvaluationDeterministicRunResultV1, { status: "evaluated" }>;

export type EvaluationVerifierJobRunResultV1 =
  | { status: "idle" }
  | { status: "unavailable"; reason: "CLAIM_UNAVAILABLE" | "CANDIDATE_UNAVAILABLE" | "LEASE_LOST" | "EVALUATION_UNAVAILABLE" | "PERSISTENCE_UNAVAILABLE" | "DEFER_UNAVAILABLE" | "DEFER_ACK_INVALID" }
  | { status: "deferred"; jobId: string; reason: string; availableAtUtc: string }
  | { status: "failed"; jobId: string; reason: string }
  | { status: "completed"; jobId: string; assessment: Extract<SignAndPersistEvaluationAssessmentResultV1, { ok: true }>["assessment"] };

/** Process at most one live verifier lease; every authority decision remains in PostgreSQL. */
export async function runOneEvaluationVerifierJobV1(input: {
  query?: Parameters<typeof claimEvaluationVerifierJobV1>[0]["query"];
  leaseSeconds?: number;
  loadCandidate?: (job: EvaluationVerifierJobV1) => Promise<EvaluationCandidateReadResultV1>;
  evaluate?: (job: EvaluationVerifierJobV1, candidate: Candidate) => Promise<EvaluationDeterministicRunResultV1>;
  persist?: (job: EvaluationVerifierJobV1, result: Evaluated) => Promise<SignAndPersistEvaluationAssessmentResultV1>;
} = {}): Promise<EvaluationVerifierJobRunResultV1> {
  const leaseSeconds = input.leaseSeconds ?? 120;
  const claimed = await claimEvaluationVerifierJobV1({ ...(input.query ? { query: input.query } : {}), leaseSeconds });
  if (claimed.status === "idle") return { status: "idle" };
  if (claimed.status !== "claimed") return { status: "unavailable", reason: "CLAIM_UNAVAILABLE" };

  const job = claimed.job;
  const prepared = await runWithVerifierLeaseHeartbeatV1({ job, leaseSeconds,
    ...(input.query ? { query: input.query } : {}),
    run: async (): Promise<{ status: "ready"; evaluated: Evaluated }
      | { status: "unavailable"; reason: "CANDIDATE_UNAVAILABLE" | "EVALUATION_UNAVAILABLE" }> => {
      let candidateResult: EvaluationCandidateReadResultV1;
      try {
        candidateResult = input.loadCandidate
          ? await input.loadCandidate(job)
          : await loadAuthorizedEvaluationCandidateV1({
            workspaceId: job.workspaceId, attemptId: job.attemptId, evaluationId: job.evaluationId,
          });
      } catch {
        return { status: "unavailable", reason: "CANDIDATE_UNAVAILABLE" };
      }
      if (!candidateResult.ok) return { status: "unavailable", reason: "CANDIDATE_UNAVAILABLE" };

      let evaluated: EvaluationDeterministicRunResultV1;
      try {
        evaluated = input.evaluate
          ? await input.evaluate(job, candidateResult)
          : await evaluateAuthorizedCandidateDeterministicallyV1({ job, candidate: candidateResult });
      } catch {
        return { status: "unavailable", reason: "EVALUATION_UNAVAILABLE" };
      }
      if (evaluated.status !== "evaluated") return { status: "unavailable", reason: "EVALUATION_UNAVAILABLE" };
      return { status: "ready", evaluated };
    },
  });
  if (prepared.leaseLost) return { status: "unavailable", reason: "LEASE_LOST" };
  if (prepared.value.status !== "ready") {
    const deferred = await deferEvaluationVerifierJobV1({ ...(input.query ? { query: input.query } : {}),
      jobId: job.jobId, leaseFence: job.leaseFence,
      failureCode: prepared.value.reason === "CANDIDATE_UNAVAILABLE"
        ? "VERIFIER_CANDIDATE_UNAVAILABLE" : "VERIFIER_EVALUATION_UNAVAILABLE" });
    if (deferred.status === "deferred") return { status: "deferred", jobId: deferred.jobId,
      reason: deferred.reason, availableAtUtc: deferred.availableAtUtc };
    if (deferred.status === "failed") return { status: "failed", jobId: deferred.jobId, reason: deferred.reason };
    return { status: "unavailable", reason: deferred.reason };
  }

  const renewed = await renewEvaluationVerifierJobLeaseV1({ ...(input.query ? { query: input.query } : {}),
    jobId: job.jobId, leaseFence: job.leaseFence, leaseSeconds });
  if (!renewed) return { status: "unavailable", reason: "LEASE_LOST" };

  let persisted: SignAndPersistEvaluationAssessmentResultV1;
  try {
    persisted = await (input.persist ?? persistWithVerifierAuthority)(job, prepared.value.evaluated);
  } catch {
    return { status: "unavailable", reason: "PERSISTENCE_UNAVAILABLE" };
  }
  if (!persisted.ok) return { status: "unavailable", reason: "PERSISTENCE_UNAVAILABLE" };
  return { status: "completed", jobId: job.jobId, assessment: persisted.assessment };
}

async function runWithVerifierLeaseHeartbeatV1<T>(input: {
  job: EvaluationVerifierJobV1;
  leaseSeconds: number;
  query?: Parameters<typeof claimEvaluationVerifierJobV1>[0]["query"];
  run: () => Promise<T>;
}): Promise<{ value: T; leaseLost: boolean }> {
  let leaseLost = false;
  let renewalPending = false;
  let renewalRequest: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewalPending || leaseLost) return;
    renewalPending = true;
    renewalRequest = renewEvaluationVerifierJobLeaseV1({
      ...(input.query ? { query: input.query } : {}), jobId: input.job.jobId,
      leaseFence: input.job.leaseFence, leaseSeconds: input.leaseSeconds,
    }).then((renewed) => { if (!renewed) leaseLost = true; })
      .catch(() => { leaseLost = true; })
      .finally(() => { renewalPending = false; });
  }, Math.max(5_000, Math.floor(input.leaseSeconds * 1_000 / 3)));
  let value: T;
  try {
    value = await input.run();
  } finally {
    clearInterval(timer);
    await renewalRequest;
  }
  return { value, leaseLost };
}

async function persistWithVerifierAuthority(job: EvaluationVerifierJobV1, result: Evaluated) {
  return signAndPersistEvaluationAssessmentV1({
    query: verifierDatabaseQueryV1,
    workspaceId: job.workspaceId,
    assessmentInput: result.assessmentInput,
    job: { jobId: job.jobId, leaseFence: job.leaseFence,
      candidateBytesDigest: result.candidateBytesDigest, policyDigest: result.policyDigest },
    resolveVerifierSecret: createSupabaseVaultEvaluationVerifierSecretResolverV1(verifierDatabaseQueryV1),
  });
}
