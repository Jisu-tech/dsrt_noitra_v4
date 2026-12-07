import test from "node:test";
import assert from "node:assert/strict";
import { classifyExecutionNodeArtifactUploadErrorV1, retryExecutionNodeArtifactStorageV1 }
  from "../src/execution-node-artifact-finalization.ts";

test("classifies upload conflicts for readback, transient statuses for retry, and other errors as rejection", () => {
  assert.equal(classifyExecutionNodeArtifactUploadErrorV1({ status: 409, code: "ResourceAlreadyExists" }), "already_exists");
  assert.equal(classifyExecutionNodeArtifactUploadErrorV1({ statusCode: "Duplicate" }), "already_exists");
  assert.equal(classifyExecutionNodeArtifactUploadErrorV1({ status: 429 }), "retryable");
  assert.equal(classifyExecutionNodeArtifactUploadErrorV1({ status: 503 }), "retryable");
  assert.equal(classifyExecutionNodeArtifactUploadErrorV1({ status: 403, code: "AccessDenied" }), "rejected");
  assert.equal(classifyExecutionNodeArtifactUploadErrorV1(new Error("unstructured provider error")), "rejected");
});

test("retries one transient Storage failure under the same operation", async () => {
  let calls = 0;
  const result = await retryExecutionNodeArtifactStorageV1({ operation: async () => {
    calls += 1;
    if (calls === 1) throw new Error("STORAGE_UNAVAILABLE");
    return "verified";
  } });
  assert.equal(result, "verified");
  assert.equal(calls, 2);
});

test("does not retry persistent or integrity failures", async () => {
  for (const failure of ["STORAGE_UNAVAILABLE", "OBJECT_MISSING", "PAYLOAD_INTEGRITY_INVALID"]) {
    let calls = 0;
    await assert.rejects(retryExecutionNodeArtifactStorageV1({ operation: async () => {
      calls += 1;
      throw new Error(failure);
    } }), new RegExp(failure));
    assert.equal(calls, failure === "PAYLOAD_INTEGRITY_INVALID" ? 1 : 2);
  }
});

test("lease cancellation prevents a retry and stops before another write attempt", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(retryExecutionNodeArtifactStorageV1({ signal: controller.signal,
    operation: async () => {
      calls += 1;
      controller.abort(new Error("LEASE_LOST"));
      throw new Error("STORAGE_UNAVAILABLE");
    } }), /LEASE_LOST/);
  assert.equal(calls, 1);
});
