import test from "node:test";
import assert from "node:assert/strict";
import { readExecutionNodeArtifactIdentityV1 } from "../src/execution-node-artifact-persistence.ts";

const executionJobId = "f71d90d1-2d21-4e3a-9d44-ec2cbf649dda";
const workspaceId = "13b6fc55-6a46-4e66-a0d8-97f818d177cf";
const workerId = "4e14108f-30e3-4c6d-b9ad-57dff41b6c45";
const claim = {
  schemaVersion: 1, executionJobId, workspaceId,
  routeOutboxId: "c5a98147-52e6-4a96-b9e4-27f0d0feef77",
  routeBindingId: "229b0a3b-e627-4e19-b93f-9d8290dd03e2",
  routeDecisionId: "569c7250-e442-4d44-8460-adf64e6a8407",
  runId: "959cb1ea-4390-49de-b747-c97fc902ca87",
  laneId: "ebd338c7-233f-45f1-9c67-73e01890db48",
  stageGeneration: 1, nodeId: "assemble-final", nodeOrdinal: 0,
  executionKind: "local", dependsOn: [], leaseFence: "7",
  leaseUntilUtc: "2030-01-01T00:00:00.000Z", attempt: 2,
};

test("artifact identity read is bound to the exact active lease", async () => {
  const calls = [];
  const identity = { schemaVersion: 1, executionJobId, nodeId: "assemble-final",
    createdAtUtc: "2026-12-04T10:11:12.123Z" };
  const result = await readExecutionNodeArtifactIdentityV1({ workerId, claim,
    query: async (sql, values) => {
      calls.push({ sql, values });
      return { rows: [{ identity }] };
    } });
  assert.deepEqual(result, identity);
  assert.deepEqual(calls, [{
    sql: "select private.read_execution_node_artifact_identity_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as identity",
    values: [workerId, workspaceId, executionJobId, "7"],
  }]);
});

test("artifact identity read rejects malformed and cross-node receipts", async () => {
  for (const identity of [null, { schemaVersion: 1, executionJobId,
    nodeId: "different-node", createdAtUtc: "2026-12-04T10:11:12.123Z" }]) {
    await assert.rejects(readExecutionNodeArtifactIdentityV1({ workerId, claim,
      query: async () => ({ rows: [{ identity }] }) }), /IDENTITY_RECEIPT_INVALID/);
  }
});
