import assert from "node:assert/strict";
import test from "node:test";
import { projectPublicRunSnapshotV1 } from "../src/lib/http/run-projection.ts";

const runId = "00000000-0000-4000-8000-000000000001";
const laneId = "00000000-0000-4000-8000-000000000002";
const executionJobId = "00000000-0000-4000-8000-000000000003";
const occurredAt = "2026-12-05T12:00:00.000Z";

function snapshot(events, overrides = {}) {
  return {
    schemaVersion: 1,
    runId,
    status: "running",
    statusVersion: "3",
    createdAt: occurredAt,
    input: { text: "owner task text", attachmentIds: [] },
    eventCursor: "2",
    events,
    lanes: [],
    ...overrides,
  };
}

test("public run projection allowlists progress and strips provider/private fields", () => {
  const result = projectPublicRunSnapshotV1(snapshot([
    {
      seq: "1",
      kind: "ExecutionModelProgress",
      occurredAt,
      providerApiKey: "must-not-leak-provider-key",
      payload: {
        schemaVersion: 1,
        runId,
        seq: "1",
        reasonCategory: null,
        laneId,
        stage: "execution",
        stageDisposition: "streaming",
        executionJobId,
        leaseFence: "7",
        bytesReceived: 24,
        observationSequence: 1,
      },
    },
    {
      seq: "2",
      kind: "InternalProviderReceipt",
      occurredAt,
      payload: { apiKey: "must-not-leak-secret", billing: "private billing data" },
    },
  ]));

  assert.ok(result);
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0], {
    seq: "1",
    occurredAt,
    kind: "ExecutionModelProgress",
    payload: { stage: "execution", stageDisposition: "streaming", laneId, bytesReceived: 24 },
  });
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /must-not-leak|private billing data/u);
});

test("malformed private lifecycle payloads are omitted without copying their contents", () => {
  const result = projectPublicRunSnapshotV1(snapshot([{
    seq: "1",
    kind: "ExecutionModelProgress",
    occurredAt,
    payload: {
      schemaVersion: 1,
      runId,
      seq: "1",
      reasonCategory: null,
      laneId,
      stage: "execution",
      stageDisposition: "streaming",
      executionJobId,
      leaseFence: "7",
      bytesReceived: 24,
      observationSequence: 1,
      privateReason: "provider failure detail must not leak",
    },
  }]));

  assert.ok(result);
  assert.equal(result.events.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /provider failure detail/u);
});

test("out-of-order or future events invalidate the run snapshot", () => {
  const base = {
    seq: "1",
    kind: "RunAccepted",
    occurredAt,
    payload: { profile: "live", laneKinds: ["noitra"] },
  };

  assert.equal(projectPublicRunSnapshotV1(snapshot([base, { ...base, seq: "1" }])), null);
  assert.equal(projectPublicRunSnapshotV1(snapshot([{ ...base, seq: "3" }])), null);
});
