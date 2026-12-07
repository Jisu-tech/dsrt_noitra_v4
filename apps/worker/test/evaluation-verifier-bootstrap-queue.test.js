import assert from "node:assert/strict";
import test from "node:test";
import { processOneEvaluationVerifierBootstrapJobV1 } from "../src/evaluation-verifier-bootstrap-queue.ts";

const jobId = "00000000-0000-4000-8000-000000000001";
const workspaceId = "00000000-0000-4000-8000-000000000002";
const attemptId = "00000000-0000-4000-8000-000000000003";
const evaluationId = "00000000-0000-4000-8000-000000000004";
const claim = { schemaVersion: 1, jobId, workspaceId, attemptId, leaseFence: "3",
  leaseUntilUtc: "2026-12-04T12:00:00.000Z", attemptCount: 1 };

test("returns idle when the durable outbox has no claim", async () => {
  let bootstrapCalls = 0;
  const result = await processOneEvaluationVerifierBootstrapJobV1({
    pool: {}, leaseSeconds: 60,
    query: async () => ({ rows: [{ job: null }] }),
    bootstrap: async () => { bootstrapCalls += 1; throw new Error("must not bootstrap"); },
  });
  assert.deepEqual(result, { status: "idle" });
  assert.equal(bootstrapCalls, 0);
});

test("successful atomic seed-and-enqueue does not issue a separate completion write", async () => {
  const statements = [];
  const result = await processOneEvaluationVerifierBootstrapJobV1({
    pool: {}, leaseSeconds: 60,
    query: async (sql, values) => { statements.push({ sql, values }); return { rows: [{ job: claim }] }; },
    bootstrap: async (input) => {
      assert.deepEqual(input, { pool: {}, bootstrapJobId: jobId, leaseFence: "3", workspaceId, attemptId });
      return { status: "queued", evaluationId, jobId: "00000000-0000-4000-8000-000000000005", replayed: false };
    },
  });
  assert.deepEqual(result, { status: "queued", evaluationId,
    jobId: "00000000-0000-4000-8000-000000000005", replayed: false });
  assert.equal(statements.length, 1);
  assert.match(statements[0].sql, /claim_evaluation_verifier_bootstrap_job_v1/u);
});

test("defers a transient bootstrap failure with a bounded allowlisted reason", async () => {
  const statements = [];
  const result = await processOneEvaluationVerifierBootstrapJobV1({
    pool: {}, leaseSeconds: 60,
    query: async (sql, values) => {
      statements.push({ sql, values });
      return statements.length === 1 ? { rows: [{ job: claim }] } : { rows: [{ deferred: {
        schemaVersion: 1, jobId, leaseFence: "3", state: "queued",
        availableAtUtc: "2026-12-04T12:01:00.000Z", lastFailureCode: "BOOTSTRAP_POLICY_UNAVAILABLE",
      } }] };
    },
    bootstrap: async () => ({ status: "unavailable", reason: "POLICY_UNAVAILABLE" }),
  });
  assert.deepEqual(result, { status: "deferred", jobId,
    reason: "BOOTSTRAP_POLICY_UNAVAILABLE", availableAtUtc: "2026-12-04T12:01:00.000Z" });
  assert.equal(statements.length, 2);
  assert.match(statements[1].sql, /defer_evaluation_verifier_bootstrap_job_v1/u);
  assert.deepEqual(statements[1].values, [jobId, "3", "BOOTSTRAP_POLICY_UNAVAILABLE"]);
});

test("surfaces terminal quarantine after the retry budget is exhausted", async () => {
  const statements = [];
  const result = await processOneEvaluationVerifierBootstrapJobV1({
    pool: {}, leaseSeconds: 60,
    query: async (sql, values) => {
      statements.push({ sql, values });
      return statements.length === 1 ? { rows: [{ job: { ...claim, attemptCount: 12 } }] }
        : { rows: [{ deferred: { schemaVersion: 1, jobId, leaseFence: "3", state: "dead_letter",
          availableAtUtc: null, lastFailureCode: "BOOTSTRAP_POLICY_INVALID" } }] };
    },
    bootstrap: async () => ({ status: "unavailable", reason: "POLICY_INVALID" }),
  });
  assert.deepEqual(result, { status: "dead_letter", jobId, reason: "BOOTSTRAP_POLICY_INVALID" });
  assert.equal(statements.length, 2);
});

test("does not process malformed lease receipts", async () => {
  let bootstrapCalls = 0;
  const result = await processOneEvaluationVerifierBootstrapJobV1({
    pool: {}, leaseSeconds: 60,
    query: async () => ({ rows: [{ job: { ...claim, leaseFence: "0" } }] }),
    bootstrap: async () => { bootstrapCalls += 1; throw new Error("must not bootstrap"); },
  });
  assert.deepEqual(result, { status: "unavailable", reason: "CLAIM_ACK_INVALID" });
  assert.equal(bootstrapCalls, 0);
});
