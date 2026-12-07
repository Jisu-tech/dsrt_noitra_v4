import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapEvaluationVerifierJobV1 } from "../src/evaluation-verifier-bootstrap.ts";

const workspaceId = "00000000-0000-4000-8000-000000000001";
const attemptId = "00000000-0000-4000-8000-000000000002";
const bootstrapJobId = "00000000-0000-4000-8000-000000000003";

test("rejects malformed identities before making a database request", async () => {
  let calls = 0;
  const pool = { query: async () => { calls += 1; throw new Error("unexpected query"); } };
  assert.deepEqual(await bootstrapEvaluationVerifierJobV1({
    pool,
    bootstrapJobId,
    leaseFence: "1",
    workspaceId: "not-a-uuid",
    attemptId,
  }), { status: "unavailable", reason: "INPUT_INVALID" });
  assert.equal(calls, 0);
});

test("refuses an invalid source projection before candidate or persistence calls", async () => {
  const queries = [];
  const pool = { query: async (sql, values) => {
    queries.push({ sql, values });
    return { rows: [{ source: null }] };
  } };
  assert.deepEqual(await bootstrapEvaluationVerifierJobV1({ pool, workspaceId, attemptId, bootstrapJobId, leaseFence: "1" }), {
    status: "unavailable", reason: "SOURCE_INVALID",
  });
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /read_evaluation_verifier_bootstrap_source_v1/u);
  assert.deepEqual(queries[0].values, [workspaceId, attemptId]);
});
