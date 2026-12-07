import assert from "node:assert/strict";
import test from "node:test";
import { runOneEvaluationVerifierJobV1 } from "../src/evaluation-job-runner.js";

const job = {
  schemaVersion: 1 as const, jobId: "00000000-0000-4000-8000-000000000099",
  workspaceId: "00000000-0000-4000-8000-000000000010",
  attemptId: "00000000-0000-4000-8000-000000000011",
  evaluationId: "00000000-0000-4000-8000-000000000012",
  candidateManifestDigest: "a".repeat(64), leaseOwner: "noitra_verifier_login.moikmkmowvizespxikas",
  leaseFence: "3", leaseUntilUtc: "2026-12-03T12:00:00.000Z",
};

test("runs one claimed verifier job through candidate evaluation, lease renewal, and persistence", async () => {
  const calls: string[] = [];
  const ack = { schemaVersion: 1, evaluationId: job.evaluationId, inputDigest: "b".repeat(64),
    resultDigest: "c".repeat(64), overall: "all_pass", interpretation: "receipt_binding_only", replayed: false };
  const result = await runOneEvaluationVerifierJobV1({
    leaseSeconds: 60,
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes("claim_evaluation_verifier_job_v1")) return { rows: [{ job }] };
      if (sql.includes("renew_evaluation_verifier_job_v1")) return { rows: [{ lease: {
        schemaVersion: 1, jobId: job.jobId, leaseFence: job.leaseFence, leaseUntilUtc: "2026-12-03T12:01:00.000Z",
      } }] };
      throw new Error("unexpected database command");
    },
    loadCandidate: async (claimed) => {
      assert.equal(claimed.jobId, job.jobId);
      return { ok: true } as never;
    },
    evaluate: async (claimed, candidate) => {
      assert.equal(claimed.leaseFence, job.leaseFence);
      assert.equal(candidate.ok, true);
      return { status: "evaluated", policyDigest: "d".repeat(64), candidateBytesDigest: "e".repeat(64) } as never;
    },
    persist: async () => ({ ok: true, assessment: ack } as never),
  });
  assert.deepEqual(result, { status: "completed", jobId: job.jobId, assessment: ack });
  assert.equal(calls.length, 2);
  assert.match(calls[0]!, /claim_evaluation_verifier_job_v1/);
  assert.match(calls[1]!, /renew_evaluation_verifier_job_v1/);
});

test("never persists an evaluation after candidate source loading fails", async () => {
  let persisted = false;
  const result = await runOneEvaluationVerifierJobV1({
    query: async (sql) => sql.includes("claim_evaluation_verifier_job_v1")
      ? { rows: [{ job }] }
      : { rows: [{ deferred: { schemaVersion: 1, jobId: job.jobId, leaseFence: job.leaseFence,
        state: "queued", availableAtUtc: "2026-12-03T12:02:00.000Z",
        lastFailureCode: "VERIFIER_CANDIDATE_UNAVAILABLE", attemptCount: 1 } }] },
    loadCandidate: async () => ({ ok: false, reason: "SOURCE_UNAVAILABLE" }),
    evaluate: async () => { throw new Error("must not evaluate"); },
    persist: async () => { persisted = true; return { ok: false, reason: "PERSISTENCE_FAILED" }; },
  });
  assert.deepEqual(result, { status: "deferred", jobId: job.jobId,
    reason: "VERIFIER_CANDIDATE_UNAVAILABLE", availableAtUtc: "2026-12-03T12:02:00.000Z" });
  assert.equal(persisted, false);
});

test("never persists when the claimed lease cannot be renewed", async () => {
  let persisted = false;
  const result = await runOneEvaluationVerifierJobV1({
    query: async (sql) => sql.includes("claim_evaluation_verifier_job_v1")
      ? { rows: [{ job }] } : { rows: [{ lease: null }] },
    loadCandidate: async () => ({ ok: true } as never),
    evaluate: async () => ({ status: "evaluated" } as never),
    persist: async () => { persisted = true; return { ok: false, reason: "PERSISTENCE_FAILED" }; },
  });
  assert.deepEqual(result, { status: "unavailable", reason: "LEASE_LOST" });
  assert.equal(persisted, false);
});

test("renews the verifier lease while candidate retrieval is still running", async () => {
  const calls: string[] = [];
  const result = await runOneEvaluationVerifierJobV1({
    leaseSeconds: 15,
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes("claim_evaluation_verifier_job_v1")) return { rows: [{ job }] };
      if (sql.includes("renew_evaluation_verifier_job_v1")) return { rows: [{ lease: {
        schemaVersion: 1, jobId: job.jobId, leaseFence: job.leaseFence,
        leaseUntilUtc: "2026-12-03T12:01:00.000Z",
      } }] };
      if (sql.includes("defer_evaluation_verifier_job_v1")) return { rows: [{ deferred: {
        schemaVersion: 1, jobId: job.jobId, leaseFence: job.leaseFence, state: "queued",
        availableAtUtc: "2026-12-03T12:02:00.000Z",
        lastFailureCode: "VERIFIER_CANDIDATE_UNAVAILABLE", attemptCount: 1,
      } }] };
      throw new Error("unexpected database command");
    },
    loadCandidate: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_200));
      return { ok: false, reason: "SOURCE_UNAVAILABLE" };
    },
    persist: async () => { throw new Error("must not persist"); },
  });
  assert.deepEqual(result, { status: "deferred", jobId: job.jobId,
    reason: "VERIFIER_CANDIDATE_UNAVAILABLE", availableAtUtc: "2026-12-03T12:02:00.000Z" });
  assert.equal(calls.filter((sql) => sql.includes("renew_evaluation_verifier_job_v1")).length, 1);
});
