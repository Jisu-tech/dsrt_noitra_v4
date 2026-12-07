import assert from "node:assert/strict";
import test from "node:test";
import { readExecutionNodeCandidateV1 } from "../src/execution-node-artifact-persistence.ts";
import { readExecutionCandidateObjectV1 } from "../src/storage-broker.ts";
import { readExecutionOutputSchemaV1 } from "../src/execution-output-schema.ts";

test("an expired execution signal stops candidate reads before database access", async () => {
  const controller = new AbortController();
  const reason = new Error("EXECUTION_NODE_LEASE_LOST");
  controller.abort(reason);
  let queried = false;
  await assert.rejects(readExecutionNodeCandidateV1({
    query: async () => { queried = true; return { rows: [] }; },
    workerId: "invalid",
    claim: null,
    nodeInputs: null,
    signal: controller.signal,
  }), reason);
  assert.equal(queried, false);
});

test("an expired execution signal stops candidate Storage reads before configuration or network access", async () => {
  const controller = new AbortController();
  const reason = new Error("EXECUTION_NODE_LEASE_LOST");
  controller.abort(reason);
  await assert.rejects(readExecutionCandidateObjectV1({
    pool: null,
    requestProof: null,
    manifest: null,
    signal: controller.signal,
  }), reason);
});

test("an expired execution signal stops schema reads before database access", async () => {
  const controller = new AbortController();
  const reason = new Error("EXECUTION_NODE_LEASE_LOST");
  controller.abort(reason);
  await assert.rejects(readExecutionOutputSchemaV1({
    pool: null,
    workerId: "invalid",
    claim: null,
    nodeInputs: null,
    signal: controller.signal,
  }), reason);
});
