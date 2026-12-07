import assert from "node:assert/strict";
import test from "node:test";
import { requestEvaluationVerifierJobV1 } from "../src/evaluation-verifier-job.js";

const ids = { workspaceId: "00000000-0000-4000-8000-000000000010",
  attemptId: "00000000-0000-4000-8000-000000000011", evaluationId: "00000000-0000-4000-8000-000000000012" };
const ack = { schemaVersion: 1, jobId: "00000000-0000-4000-8000-000000000099", ...ids,
  candidateManifestDigest: "a".repeat(64), state: "queued", replayed: false };

test("requests a verifier job through the worker RPC and validates its source binding", async () => {
  let call: { sql: string; values: readonly unknown[] } | undefined;
  const result = await requestEvaluationVerifierJobV1({ ...ids, query: async (sql, values) => {
    call = { sql, values };
    return { rows: [{ job: ack }] };
  } });
  assert.deepEqual(call, {
    sql: "select private.request_evaluation_verifier_job_v1($1::uuid,$2::uuid,$3::uuid) as job",
    values: [ids.workspaceId, ids.attemptId, ids.evaluationId],
  });
  assert.deepEqual(result, { ok: true, jobId: ack.jobId, state: "queued", replayed: false });
});

test("refuses malformed IDs before issuing an RPC", async () => {
  let called = false;
  const result = await requestEvaluationVerifierJobV1({ ...ids, evaluationId: "bad", query: async () => {
    called = true;
    return { rows: [{ job: ack }] };
  } });
  assert.deepEqual(result, { ok: false, reason: "INPUT_INVALID" });
  assert.equal(called, false);
});

test("fails closed on database failure or malformed acknowledgements", async () => {
  assert.deepEqual(await requestEvaluationVerifierJobV1({ ...ids, query: async () => {
    throw new Error("sensitive database details");
  } }), { ok: false, reason: "REQUEST_UNAVAILABLE" });
  assert.deepEqual(await requestEvaluationVerifierJobV1({ ...ids,
    query: async () => ({ rows: [{ job: { ...ack, workspaceId: "00000000-0000-4000-8000-000000000099" } }] }) }),
  { ok: false, reason: "ACK_INVALID" });
});
