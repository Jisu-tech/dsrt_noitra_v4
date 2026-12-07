import test from "node:test";
import assert from "node:assert/strict";
import { deriveExecutionNodeArtifactIdsV1 } from "../src/execution-node-artifact-identity.ts";

const jobId = "f71d90d1-2d21-4e3a-9d44-ec2cbf649dda";

test("execution node artifact and output object identities are stable across retries", () => {
  const first = deriveExecutionNodeArtifactIdsV1({ executionJobId: jobId,
    nodeId: "assemble-final", outputPorts: ["answer", "citations"] });
  const replay = deriveExecutionNodeArtifactIdsV1({ executionJobId: jobId,
    nodeId: "assemble-final", outputPorts: ["answer", "citations"] });
  assert.equal(first.artifactId, replay.artifactId);
  assert.deepEqual([...first.outputObjectRefs], [...replay.outputObjectRefs]);
});

test("identities are UUID v5 values scoped by durable node job and output port", () => {
  const base = deriveExecutionNodeArtifactIdsV1({ executionJobId: jobId,
    nodeId: "assemble-final", outputPorts: ["answer", "citations"] });
  const otherNode = deriveExecutionNodeArtifactIdsV1({ executionJobId: jobId,
    nodeId: "assemble-other", outputPorts: ["answer", "citations"] });
  const otherJob = deriveExecutionNodeArtifactIdsV1({ executionJobId: "13b6fc55-6a46-4e66-a0d8-97f818d177cf",
    nodeId: "assemble-final", outputPorts: ["answer", "citations"] });
  for (const value of [base.artifactId, ...base.outputObjectRefs.values()]) {
    assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  assert.notEqual(base.artifactId, otherNode.artifactId);
  assert.notEqual(base.artifactId, otherJob.artifactId);
  assert.notEqual(base.outputObjectRefs.get("answer"), base.outputObjectRefs.get("citations"));
});

test("invalid or ambiguous node identity inputs fail closed", () => {
  assert.throws(() => deriveExecutionNodeArtifactIdsV1({ executionJobId: "not-a-uuid",
    nodeId: "assemble-final", outputPorts: ["answer"] }), /IDENTITY_INVALID/);
  assert.throws(() => deriveExecutionNodeArtifactIdsV1({ executionJobId: jobId,
    nodeId: "assemble-final", outputPorts: ["answer", "answer"] }), /IDENTITY_INVALID/);
});
