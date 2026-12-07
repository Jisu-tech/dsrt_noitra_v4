import assert from "node:assert/strict";
import test from "node:test";
import { claimEvaluationVerifierJobV1, deferEvaluationVerifierJobV1, renewEvaluationVerifierJobLeaseV1 } from "../src/evaluation-job.js";

const job = {
  schemaVersion: 1,
  jobId: "00000000-0000-4000-8000-000000000099",
  workspaceId: "00000000-0000-4000-8000-000000000010",
  attemptId: "00000000-0000-4000-8000-000000000011",
  evaluationId: "00000000-0000-4000-8000-000000000012",
  candidateManifestDigest: "a".repeat(64),
  leaseOwner: "noitra_verifier_login.moikmkmowvizespxikas",
  leaseFence: "9223372036854775807",
  leaseUntilUtc: "2026-12-03T12:00:00.000Z",
};

test("claims only a strict identity-bound lease projection with bigint fence as text", async () => {
  let call: { sql: string; values: readonly unknown[] } | undefined;
  const result = await claimEvaluationVerifierJobV1({ leaseSeconds: 120, query: async (sql, values) => {
    call = { sql, values };
    return { rows: [{ job }] };
  } });
  assert.deepEqual(call, { sql: "select private.claim_evaluation_verifier_job_v1($1::integer) as job", values: [120] });
  assert.deepEqual(result, { status: "claimed", job });
});

test("returns idle when the database queue has no work", async () => {
  assert.deepEqual(await claimEvaluationVerifierJobV1({ leaseSeconds: 60,
    query: async () => ({ rows: [{ job: null }] }) }), { status: "idle" });
});

test("rejects invalid or mismatched lease projections without leaking database errors", async () => {
  assert.deepEqual(await claimEvaluationVerifierJobV1({ leaseSeconds: 2,
    query: async () => ({ rows: [{ job }] }) }), { status: "unavailable", reason: "CLAIM_INVALID" });
  assert.deepEqual(await claimEvaluationVerifierJobV1({ leaseSeconds: 60,
    query: async () => { throw new Error("password-bearing database detail"); } }),
  { status: "unavailable", reason: "DATABASE_UNAVAILABLE" });
  assert.deepEqual(await claimEvaluationVerifierJobV1({ leaseSeconds: 60,
    query: async () => ({ rows: [{ job: { ...job, leaseFence: 9_223_372_036_854_775_808n.toString() } }] }) }),
  { status: "unavailable", reason: "CLAIM_INVALID" });
});

test("renews only the exact currently leased job and fence", async () => {
  let call: { sql: string; values: readonly unknown[] } | undefined;
  const renewed = await renewEvaluationVerifierJobLeaseV1({
    jobId: job.jobId, leaseFence: job.leaseFence, leaseSeconds: 120,
    query: async (sql, values) => {
      call = { sql, values };
      return { rows: [{ lease: { schemaVersion: 1, jobId: job.jobId, leaseFence: job.leaseFence,
        leaseUntilUtc: "2026-12-03T12:02:00.000Z" } }] };
    },
  });
  assert.equal(renewed, true);
  assert.deepEqual(call, { sql: "select private.renew_evaluation_verifier_job_v1($1::uuid,$2::bigint,$3::integer) as lease",
    values: [job.jobId, job.leaseFence, 120] });
  assert.equal(await renewEvaluationVerifierJobLeaseV1({ jobId: job.jobId, leaseFence: "1", leaseSeconds: 120,
    query: async () => { throw new Error("lease lost"); } }), false);
});

test("defers verifier work with the exact live lease and bounded failure code", async () => {
  let call: { sql: string; values: readonly unknown[] } | undefined;
  const result = await deferEvaluationVerifierJobV1({ jobId: job.jobId, leaseFence: job.leaseFence,
    failureCode: "VERIFIER_CANDIDATE_UNAVAILABLE", query: async (sql, values) => {
      call = { sql, values };
      return { rows: [{ deferred: { schemaVersion: 1, jobId: job.jobId, leaseFence: job.leaseFence,
        state: "queued", availableAtUtc: "2026-12-03T12:02:00.000Z",
        lastFailureCode: "VERIFIER_CANDIDATE_UNAVAILABLE", attemptCount: 1 } }] };
    } });
  assert.deepEqual(result, { status: "deferred", jobId: job.jobId,
    reason: "VERIFIER_CANDIDATE_UNAVAILABLE", availableAtUtc: "2026-12-03T12:02:00.000Z" });
  assert.deepEqual(call, { sql: "select private.defer_evaluation_verifier_job_v1($1::uuid,$2::bigint,$3::text) as deferred",
    values: [job.jobId, job.leaseFence, "VERIFIER_CANDIDATE_UNAVAILABLE"] });
});

test("marks exhausted verifier retries terminal without an availability timestamp", async () => {
  const result = await deferEvaluationVerifierJobV1({ jobId: job.jobId, leaseFence: job.leaseFence,
    failureCode: "VERIFIER_EVALUATION_UNAVAILABLE", query: async () => ({ rows: [{ deferred: {
      schemaVersion: 1, jobId: job.jobId, leaseFence: job.leaseFence, state: "failed",
      availableAtUtc: null, lastFailureCode: "VERIFIER_EVALUATION_UNAVAILABLE", attemptCount: 12,
    } }] }) });
  assert.deepEqual(result, { status: "failed", jobId: job.jobId, reason: "VERIFIER_EVALUATION_UNAVAILABLE" });
});
