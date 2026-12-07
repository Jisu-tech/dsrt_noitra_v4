import assert from "node:assert/strict";
import test from "node:test";
import { rankAuthorizedChunksV1 } from "@noitra/context";

const invalidButSchemaValidChunk = {
  chunkId: "0".repeat(64),
  storageId: "00000000-0000-8000-8000-000000000000",
  sourceId: "source.task",
  sourceVersionId: "version.task",
  representationId: "representation.task",
  representationDigest: "0".repeat(64),
  accessEpoch: 0,
  startByte: 0,
  endByte: 4,
  locationRef: "location.full",
  logicalRegionId: "region.full",
  payloadDigest: "0".repeat(64),
  byteLength: 4,
  text: "task",
  searchProjection: "task",
  searchNormalizerRevision: "unicode-nfkc-lower-v1",
  chunkerRevision: "text-chunker-2048-v2",
  authority: "user_supplied",
  trust: "task_instruction",
  visibleToObjectiveIds: ["objective.main"],
  requiredForIds: [],
};

test("rejects invalid query rounds and empty term projections before indexing chunks", () => {
  for (const query of [
    { objectiveId: "objective.main", round: 2, text: "task", exactPhrases: [] },
    { objectiveId: "objective.main", round: 1, text: "!!!", exactPhrases: [] },
  ]) {
    const result = rankAuthorizedChunksV1({ schemaVersion: 1, queries: [query], chunks: [invalidButSchemaValidChunk] });
    assert.deepEqual(result, { ok: false, reason: "INPUT_INVALID" });
  }
});

test("rejects noncontiguous multi-round query schedules before chunk processing", () => {
  const result = rankAuthorizedChunksV1({
    schemaVersion: 1,
    queries: [
      { objectiveId: "objective.main", round: 1, text: "task", exactPhrases: [] },
      { objectiveId: "objective.main", round: 3, text: "task", exactPhrases: [] },
    ],
    chunks: [invalidButSchemaValidChunk],
  });
  assert.deepEqual(result, { ok: false, reason: "INPUT_INVALID" });
});
