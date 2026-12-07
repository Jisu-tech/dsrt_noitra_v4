import assert from "node:assert/strict";
import test from "node:test";
import { ObjectiveRelationshipV1, objectiveRelationshipsAreValidV1 } from "../dist/v1/assessment.js";

const evidence = [{ kind: "span", sourceId: "prompt.original", sha256: "a".repeat(64), startByte: 0, endByte: 24 }];

function independent(objectiveIds = ["objective.01", "objective.02"]) {
  return { kind: "independent_set", objectiveIds, evidence };
}

function dependency(objectiveId, prerequisiteObjectiveId) {
  return { kind: "depends_on", objectiveId, prerequisiteObjectiveId, evidence };
}

test("accepts source-backed explicit independence and dependencies", () => {
  assert.equal(ObjectiveRelationshipV1.safeParse(independent()).success, true);
  assert.equal(ObjectiveRelationshipV1.safeParse(dependency("objective.02", "objective.01")).success, true);
  assert.equal(objectiveRelationshipsAreValidV1(["objective.01", "objective.02"], [independent()]), true);
  assert.equal(objectiveRelationshipsAreValidV1(["objective.01", "objective.02"], [dependency("objective.02", "objective.01")]), true);
});

test("rejects malformed, unsorted, and duplicate objective relationship references", () => {
  assert.equal(ObjectiveRelationshipV1.safeParse(independent(["objective.02", "objective.01"])).success, false);
  assert.equal(ObjectiveRelationshipV1.safeParse({ ...independent(), evidence: [{ kind: "media", representationId: "a3f342de-e43a-4430-a37d-4905f785dcf9", sha256: "a".repeat(64) }] }).success, false);
  assert.equal(objectiveRelationshipsAreValidV1(["objective.01"], [independent()]), false);
  assert.equal(objectiveRelationshipsAreValidV1(["objective.01", "objective.02"], [dependency("objective.02", "objective.01"), dependency("objective.02", "objective.01")]), false);
});

test("rejects dependency cycles and independence claims contradicted by dependencies", () => {
  assert.equal(objectiveRelationshipsAreValidV1(["objective.01", "objective.02"], [
    dependency("objective.02", "objective.01"),
    dependency("objective.01", "objective.02"),
  ]), false);
  assert.equal(objectiveRelationshipsAreValidV1(["objective.01", "objective.02"], [
    dependency("objective.02", "objective.01"),
    independent(),
  ]), false);
});
