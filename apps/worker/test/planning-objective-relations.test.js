import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { assessSealedPromptIntakeV1 } from "@noitra/assessment";
import { freezeContextScopeV1 } from "@noitra/context";
import { explicitlyIndependentDeliverableCountV1 } from "../dist/planning-runner.js";

const objectiveIds = ["objective.01", "objective.02"];
const evidence = [{ kind: "span", sourceId: "prompt.original", sha256: "a".repeat(64), startByte: 0, endByte: 21 }];
const inputs = {
  assessment: {
    body: {
      decision: { kind: "proceed", allowedIds: objectiveIds },
      objectiveRelationships: [{ kind: "independent_set", objectiveIds, evidence }],
    },
  },
  scope: {
    body: {
      members: [{
        visibleToObjectiveIds: objectiveIds,
        source: { kind: "task", sourceId: "run.1", assessmentSourceId: "prompt.original", representationId: "input.1", representationDigest: "a".repeat(64) },
      }],
    },
  },
  contextPack: { body: { disposition: "ready" } },
};
const context = {
  authorizedObjectiveIds: objectiveIds,
  requiredDeliverables: objectiveIds.map((objectiveId) => ({ objectiveId, mandatory: true })),
};

test("counts only mandatory deliverables in a source-backed independent set", () => {
  assert.equal(explicitlyIndependentDeliverableCountV1(inputs, context), 2);
});

test("requires relationship evidence to be visible to every authorized objective", () => {
  const restricted = structuredClone(inputs);
  restricted.scope.body.members[0].visibleToObjectiveIds = ["objective.01"];
  assert.equal(explicitlyIndependentDeliverableCountV1(restricted, context), 0);
});

test("keeps unknown, dependent, partial, and single-objective work out of parallel selection", () => {
  const dependent = structuredClone(inputs);
  dependent.assessment.body.objectiveRelationships = [{ kind: "depends_on", objectiveId: "objective.02", prerequisiteObjectiveId: "objective.01", evidence }];
  assert.equal(explicitlyIndependentDeliverableCountV1(dependent, context), 0);

  const partial = structuredClone(inputs);
  partial.contextPack.body.disposition = "partial";
  assert.equal(explicitlyIndependentDeliverableCountV1(partial, context), 0);

  assert.equal(explicitlyIndependentDeliverableCountV1(inputs, {
    authorizedObjectiveIds: ["objective.01"],
    requiredDeliverables: [{ objectiveId: "objective.01", mandatory: true }],
  }), 0);
});

test("carries assessed independence evidence through the frozen context scope", () => {
  const text = "Independently summarize the report and extract every date in JSON.";
  const intakeBody = {
    schemaVersion: 1,
    originalText: text,
    taskTextSource: { kind: "prompt" },
    attachments: [],
    intakePolicyRevision: "intake.policy.v1",
  };
  const intake = { schemaVersion: 1, digest: digestJson(intakeBody), body: intakeBody };
  const assessed = assessSealedPromptIntakeV1({
    schemaVersion: 1,
    intake,
    lane: "noitra",
    policyRevision: "policy.v1",
    taxonomyRevision: "taxonomy.v1",
    rulesRevision: "assessment-en-basic-v1",
  });
  assert.equal(assessed.ok, true);
  if (!assessed.ok) return;
  const sourceDigest = createHash("sha256").update(text, "utf8").digest("hex");
  const objectiveIds = assessed.assessment.body.decision.kind === "proceed"
    ? assessed.assessment.body.decision.allowedIds : [];
  const result = freezeContextScopeV1({
    schemaVersion: 1,
    assessment: assessed.assessment,
    workspaceId: "workspace.1",
    principalId: "principal.1",
    runId: "run.1",
    laneId: "lane.1",
    stageGeneration: 1,
    membershipEpoch: 1,
    mode: "work",
    lane: "noitra",
    policyRevision: "policy.v1",
    admissionReferenceTimeUtc: "2026-12-04T00:00:00.000Z",
    admittedObjectiveIds: objectiveIds,
    members: [{
      scopeOrdinal: 0,
      source: {
        sourceId: "run.1",
        assessmentSourceId: "prompt.original",
        versionId: "task.version.1",
        kind: "task",
        representationId: "input.1",
        representationDigest: sourceDigest,
        accessEpoch: 0,
        authority: "user_supplied",
      },
      grantId: "grant.1",
      grantEpoch: 1,
      admissionClass: "task_input",
      visibleToObjectiveIds: objectiveIds,
      purposes: ["planning", "retrieval"],
    }],
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.scope.body.admittedObjectiveIds, ["objective.01", "objective.02"]);
});
