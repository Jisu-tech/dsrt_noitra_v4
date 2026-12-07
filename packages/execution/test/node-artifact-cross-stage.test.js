import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import {
  executeLocalOperationV1,
  sealExecutionNodeArtifactV1,
  verifyExecutionNodeArtifactManifestV1,
  verifyExecutionNodeArtifactLineageV1,
  verifyExecutionNodeArtifactLineageScopeV1,
  verifyExecutionNodeArtifactSetV1,
} from "../src/index.ts";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const limit = {
  maxMaterializedBytes: 16_384,
  maxOutputTokens: 512,
  maxDispatches: 1,
  maxAttempts: 1,
  maxWallMs: 30_000,
};
const inputText = new TextEncoder().encode("Verified predecessor output.");
const operation = {
  id: "text.concat.v1",
  revision: "1.0.0",
  ordering: "declared_edge_order",
  separator: "\n\n",
  inputMediaType: "text/plain",
  outputMediaType: "text/plain",
};

function planFixture() {
  const digest = "a".repeat(64);
  const body = {
    schemaVersion: 1,
    mode: "work",
    lane: "noitra",
    intakeDigest: digest,
    assessmentDigest: digest,
    contextPackDigest: digest,
    scopeDigest: digest,
    policyRevision: "policy.v1",
    recipeCatalogRevision: "catalog.v1",
    recipeRevision: "recipe.v1",
    templateId: "template.v1",
    templateRevision: "template-revision.v1",
    strategy: "sequential",
    nodes: [
      {
        id: "generate",
        kind: "generate",
        recipeStepRef: "recipe.v1/generate",
        objectiveIds: ["objective"],
        deliverableIds: ["deliverable"],
        dependsOn: [],
        inputs: [{ kind: "task", intakeDigest: digest }],
        outputs: [{ port: "text", schemaRef: "schema.text.v1" }],
        capabilityRequirementIds: [],
        requiredGateIds: [],
        limits: limit,
        required: true,
      },
      {
        id: "assemble",
        kind: "assemble",
        recipeStepRef: "recipe.v1/assemble",
        localOperation: operation,
        objectiveIds: ["objective"],
        deliverableIds: ["deliverable"],
        dependsOn: ["generate"],
        inputs: [{ kind: "edge", producerId: "generate", port: "text", schemaRef: "schema.text.v1" }],
        outputs: [{ port: "text", schemaRef: "schema.text.v1" }],
        capabilityRequirementIds: [],
        requiredGateIds: [],
        limits: limit,
        required: true,
      },
    ],
    finalPorts: [{ deliverableId: "deliverable", nodeId: "assemble", port: "text" }],
    mandatoryChecks: [],
    continuedObjectiveIds: ["objective"],
    omittedObjectiveIds: [],
  };
  return {
    schemaVersion: 1,
    body,
    digest: digestJson(body),
    resourceUpperBound: {
      maxMaterializedBytes: 32_768,
      maxOutputTokens: 1_024,
      maxDispatchAttempts: 2,
      maxWallMs: 60_000,
    },
  };
}

function artifactFor({ plan, nodeId, routeBindingId, stageGeneration, workspaceId = uuid(1), predecessorArtifacts = [], outputBytes = inputText }) {
  const now = new Date().toISOString();
  return sealExecutionNodeArtifactV1({
    scope: {
      artifactId: uuid(stageGeneration * 10 + (nodeId === "generate" ? 1 : 2)),
      workspaceId,
      runId: uuid(2),
      laneId: uuid(3),
      routeBindingId,
      stageGeneration,
      executionJobId: uuid(stageGeneration * 10 + (nodeId === "generate" ? 3 : 4)),
      nodeId,
      createdAtUtc: now,
    },
    plan,
    predecessorArtifacts,
    outputs: [{
      port: "text",
      schemaRef: "schema.text.v1",
      objectRef: uuid(stageGeneration * 10 + (nodeId === "generate" ? 5 : 6)),
      declaredMediaType: "text/plain",
      schemaValidation: {
        schemaDigest: "b".repeat(64),
        validatorRevision: "text-validator.v1",
        validatedContentSha256: sha256(outputBytes),
        verdict: "pass",
      },
      bytes: outputBytes,
    }],
  });
}

test("seals, verifies, and executes a plan edge across route-binding stages", () => {
  const plan = planFixture();
  const parent = artifactFor({
    plan,
    nodeId: "generate",
    routeBindingId: uuid(20),
    stageGeneration: 1,
  });
  assert.ok(parent);

  const child = artifactFor({
    plan,
    nodeId: "assemble",
    routeBindingId: uuid(21),
    stageGeneration: 2,
    predecessorArtifacts: [parent],
  });
  assert.ok(child, "a valid predecessor from an earlier binding stage must be accepted");
  assert.ok(verifyExecutionNodeArtifactManifestV1({ artifact: child, plan, predecessorArtifacts: [parent] }));
  assert.ok(verifyExecutionNodeArtifactLineageV1({ plan, nodeId: "assemble", artifacts: [parent] }));
  assert.equal(verifyExecutionNodeArtifactLineageScopeV1({ artifacts: [parent], workspaceId: uuid(1),
    runId: uuid(2), laneId: uuid(3), planDigest: plan.digest }), true);
  assert.ok(verifyExecutionNodeArtifactSetV1({ schemaVersion: 1, plan, artifacts: [parent, child] }));

  const result = executeLocalOperationV1({
    operation,
    plan,
    nodeId: "assemble",
    predecessorArtifacts: [parent],
    inputBytesByEdge: new Map([["generate\u0000text", inputText]]),
    maxOutputBytes: 16_384,
  });
  assert.equal(result.ok, true);
  assert.equal(new TextDecoder().decode(result.bytes), "Verified predecessor output.");
});

test("rejects a predecessor from another workspace despite matching plan and edge", () => {
  const plan = planFixture();
  const parent = artifactFor({
    plan,
    nodeId: "generate",
    routeBindingId: uuid(20),
    stageGeneration: 1,
    workspaceId: uuid(30),
  });
  assert.ok(parent);

  const child = sealExecutionNodeArtifactV1({
    scope: {
      artifactId: uuid(42),
      workspaceId: uuid(1),
      runId: uuid(2),
      laneId: uuid(3),
      routeBindingId: uuid(21),
      stageGeneration: 2,
      executionJobId: uuid(44),
      nodeId: "assemble",
      createdAtUtc: new Date().toISOString(),
    },
    plan,
    predecessorArtifacts: [parent],
    outputs: [{
      port: "text",
      schemaRef: "schema.text.v1",
      objectRef: uuid(46),
      declaredMediaType: "text/plain",
      schemaValidation: {
        schemaDigest: "b".repeat(64),
        validatorRevision: "text-validator.v1",
        validatedContentSha256: sha256(inputText),
        verdict: "pass",
      },
      bytes: inputText,
    }],
  });
  assert.equal(child, null);
  assert.equal(verifyExecutionNodeArtifactLineageScopeV1({ artifacts: [parent], workspaceId: uuid(1),
    runId: uuid(2), laneId: uuid(3), planDigest: plan.digest }), false);
});
