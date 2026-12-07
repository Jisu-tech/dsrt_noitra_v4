import assert from "node:assert/strict";
import test from "node:test";
import { classifyEvaluatedResultPublicationFailureV1, processOneEvaluatedResultPublicationJobV1 }
  from "../src/evaluated-result-publication-queue.ts";

const ids = {
  jobId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000002",
  attemptId: "00000000-0000-4000-8000-000000000003",
  evaluationId: "00000000-0000-4000-8000-000000000004",
};
const claim = { schemaVersion: 1, ...ids, leaseFence: "7",
  leaseUntilUtc: "2026-12-05T12:02:00.000Z", attemptCount: 1 };
const deferred = { schemaVersion: 1, jobId: ids.jobId, leaseFence: "7", state: "queued",
  availableAtUtc: "2026-12-05T12:01:00.000Z", lastFailureCode: "PUBLICATION_SOURCE_UNAVAILABLE" };

test("publication failures map to bounded, non-sensitive retry codes", () => {
  assert.equal(classifyEvaluatedResultPublicationFailureV1(new Error("RELEASE_REPORT_REPORT_INVALID")),
    "PUBLICATION_REPORT_UNAVAILABLE");
  assert.equal(classifyEvaluatedResultPublicationFailureV1(new Error("RELEASE_PUBLICATION_ACK_INVALID")),
    "PUBLICATION_ACK_INVALID");
  assert.equal(classifyEvaluatedResultPublicationFailureV1(Object.assign(new Error("connection details"),
    { code: "ECONNRESET" })), "PUBLICATION_DATABASE_UNAVAILABLE");
  assert.equal(classifyEvaluatedResultPublicationFailureV1(new Error("secret-bearing unexpected text")),
    "PUBLICATION_INTERNAL_ERROR");
});

function queueQuery({ sourceError, source, claimValue = claim, deferValue, deferError } = {}) {
  const calls = [];
  const query = async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes("claim_evaluated_result_publication_job_v1")) return { rows: [{ job: claimValue }] };
    if (sql.includes("read_evaluation_verifier_bootstrap_source_v1")) {
      if (sourceError) throw new Error("private database detail");
      return { rows: [{ source }] };
    }
    if (sql.includes("defer_evaluated_result_publication_job_v1")) {
      if (deferError) throw new Error("private database detail");
      return { rows: [{ deferred: deferValue ?? { ...deferred, lastFailureCode: values[2] } }] };
    }
    throw new Error("unexpected publication queue call");
  };
  return { query, calls };
}

test("invalid lease bounds do not claim a publication job", async () => {
  let called = false;
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 14,
    query: async () => { called = true; return { rows: [] }; } });
  assert.deepEqual(result, { status: "unavailable", reason: "CLAIM_UNAVAILABLE" });
  assert.equal(called, false);
});

test("an empty publication queue is idle", async () => {
  const calls = [];
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 60,
    query: async (sql, values) => { calls.push({ sql, values }); return { rows: [{ job: null }] }; } });
  assert.deepEqual(result, { status: "idle" });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /claim_evaluated_result_publication_job_v1/u);
});

test("a malformed lease acknowledgement is refused before source reads", async () => {
  const harness = queueQuery({ claimValue: { ...claim, leaseFence: "0" } });
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 60, query: harness.query });
  assert.deepEqual(result, { status: "unavailable", reason: "CLAIM_ACK_INVALID" });
  assert.equal(harness.calls.length, 1);
});

test("source read failure is deferred with a bounded code and matching fence", async () => {
  const harness = queueQuery({ sourceError: true });
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 60, query: harness.query });
  assert.deepEqual(result, { status: "deferred", jobId: ids.jobId,
    reasonCode: "PUBLICATION_SOURCE_UNAVAILABLE", availableAtUtc: deferred.availableAtUtc });
  assert.equal(harness.calls.length, 3);
  assert.match(harness.calls[2].sql, /defer_evaluated_result_publication_job_v1/u);
  assert.deepEqual(harness.calls[2].values, [ids.jobId, "7", "PUBLICATION_SOURCE_UNAVAILABLE"]);
});

test("ineligible settled source is deferred and never read or published", async () => {
  const harness = queueQuery({ source: {
    schemaVersion: 1, workspaceId: ids.workspaceId, attemptId: ids.attemptId,
    runId: "00000000-0000-4000-8000-000000000005", laneId: "00000000-0000-4000-8000-000000000006",
    attemptStatus: { schemaVersion: 1, attemptId: ids.attemptId, dispatch: "finished",
      content: "candidate_ready", settlement: "unknown" },
    requestProof: {}, candidateManifest: {},
  } });
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 60, query: harness.query });
  assert.deepEqual(result, { status: "deferred", jobId: ids.jobId,
    reasonCode: "PUBLICATION_SOURCE_INVALID", availableAtUtc: deferred.availableAtUtc });
  assert.equal(harness.calls.length, 3);
  assert.match(harness.calls[2].sql, /defer_evaluated_result_publication_job_v1/u);
});

test("publication defer failure is surfaced without claiming work completed", async () => {
  const harness = queueQuery({ sourceError: true, deferError: true });
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 60, query: harness.query });
  assert.deepEqual(result, { status: "unavailable", reason: "DEFER_UNAVAILABLE" });
  assert.equal(harness.calls.length, 3);
});

test("malformed defer acknowledgement remains unavailable", async () => {
  const harness = queueQuery({ sourceError: true, deferValue: { ...deferred, leaseFence: "8" } });
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 60, query: harness.query });
  assert.deepEqual(result, { status: "unavailable", reason: "DEFER_ACK_INVALID" });
});

test("defer acknowledgement must preserve the submitted failure code", async () => {
  const harness = queueQuery({ sourceError: true,
    deferValue: { ...deferred, lastFailureCode: "PUBLICATION_SOURCE_INVALID" } });
  const result = await processOneEvaluatedResultPublicationJobV1({ pool: {}, leaseSeconds: 60, query: harness.query });
  assert.deepEqual(result, { status: "unavailable", reason: "DEFER_ACK_INVALID" });
});
