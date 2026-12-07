import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import {
  chooseContinuationV1,
  sealCalibratedUtilityEvidenceV1,
  validateContinuationDecisionV1,
} from "../dist/economics.js";

const digestA = "a".repeat(64);
const digestB = "b".repeat(64);
const digestC = "c".repeat(64);
const timestamp = "2026-12-04T00:00:00.000Z";

function candidateFor(kind = "generate") {
  const node = {
    id: "node.primary",
    kind,
    recipeStepRef: "recipe.basic@1#generate",
    objectiveIds: ["objective.answer"],
    deliverableIds: ["deliverable.answer"],
    dependsOn: [],
    inputs: [{ kind: "task", intakeDigest: digestA }],
    outputs: [{ port: "answer", schemaRef: "schema.answer.v1" }],
    capabilityRequirementIds: [],
    requiredGateIds: [],
    limits: {
      maxMaterializedBytes: 4096,
      maxOutputTokens: 256,
      maxDispatches: 1,
      maxAttempts: 1,
      maxWallMs: 30_000,
    },
    required: true,
  };
  const body = {
    schemaVersion: 1,
    mode: "work",
    lane: "noitra",
    intakeDigest: digestA,
    assessmentDigest: digestB,
    contextPackDigest: digestC,
    scopeDigest: digestA,
    policyRevision: "policy.1",
    recipeCatalogRevision: "catalog.1",
    recipeRevision: "recipe.1",
    templateId: "template.direct",
    templateRevision: "template.1",
    strategy: "direct",
    nodes: [node],
    finalPorts: [{ deliverableId: "deliverable.answer", nodeId: node.id, port: "answer" }],
    mandatoryChecks: [],
    continuedObjectiveIds: ["objective.answer"],
    omittedObjectiveIds: [],
  };
  return {
    schemaVersion: 1,
    digest: digestJson(body),
    body,
    resourceUpperBound: {
      maxMaterializedBytes: 4096,
      maxOutputTokens: 256,
      maxDispatchAttempts: 1,
      maxWallMs: 30_000,
    },
  };
}

function inputFor({ kind = "generate", lowerBoundUtilityGainPpm = 100, cost = "100", actions = true } = {}) {
  const plan = candidateFor(kind);
  const action = {
    actionId: "action.primary",
    actionRevision: "action.1",
    routeRevision: "route.1",
    planNodeId: "node.primary",
    kind,
    routePublished: true,
    routeNotRevoked: true,
    permissionAllowed: true,
    privacyAllowed: true,
    riskGatesSatisfied: true,
    mandatoryVerifierAvailable: true,
    nodeAttemptNumber: 1,
    dispatchAttempts: 1,
    reservedOutputTokens: 128,
    reservedMaterializedBytes: 1024,
    p95LatencyMs: 1000,
    costUpperBound: {
      inferenceMicrosUsd: cost,
      verificationMicrosUsd: "0",
      toolsMicrosUsd: "0",
      retrievalMicrosUsd: "0",
      repairMicrosUsd: "0",
      storageEgressMicrosUsd: "0",
      evaluationMicrosUsd: "0",
      platformAllocationMicrosUsd: "0",
    },
    utilityEvidence: sealCalibratedUtilityEvidenceV1({
      schemaVersion: 1,
      actionRevision: "action.1",
      routeRevision: "route.1",
      planDigest: plan.digest,
      planNodeId: "node.primary",
      taskStratumDigest: digestB,
      policyRevision: "policy.1",
      evaluatorRevision: "evaluator.1",
      recipeRevision: "recipe.1",
      verifierRevision: "verifier.1",
      studyDigest: digestC,
      sampleCount: 100,
      confidencePpm: 950_000,
      lowerBoundUtilityGainPpm,
      upperBoundUtilityGainPpm: Math.max(100, lowerBoundUtilityGainPpm),
      evaluatedAtUtc: "2026-12-03T00:00:00.000Z",
      validUntilUtc: "2027-01-01T00:00:00.000Z",
      revocationEpoch: 7,
    }),
  };
  return {
    schemaVersion: 1,
    plan,
    policy: {
      revision: "policy.1",
      minimumSampleCount: 50,
      minimumConfidencePpm: 900_000,
      maxActionsPerRun: 4,
      maxDispatchAttempts: 4,
    },
    policyRevision: "policy.1",
    taskStratumDigest: digestB,
    evaluatedAtUtc: timestamp,
    currentRevocationEpoch: 7,
    runTerminal: false,
    clarificationRequired: false,
    permissionAndRiskGatesPass: true,
    mandatoryChecksPass: true,
    remainingWallMs: 10_000,
    actionsTaken: 0,
    dispatchAttemptsUsed: 0,
    tenantCapMicrosUsd: "10000",
    requestedCapMicrosUsd: "10000",
    policyCapMicrosUsd: "10000",
    modeCapMicrosUsd: "10000",
    payerAvailableMicrosUsd: "10000",
    settledMicrosUsd: "0",
    heldMicrosUsd: "0",
    actions: actions ? [action] : [],
  };
}

test("selects and replay-validates a served action with positive calibrated gain", () => {
  const input = inputFor();
  const decision = chooseContinuationV1(input);
  assert.equal(decision?.status, "selected");
  assert.equal(decision?.reasonCode, "POSITIVE_CALIBRATED_GAIN_PER_DOLLAR");
  assert.equal(decision?.selectedActionId, "action.primary");
  assert.equal(decision?.incrementalCostUpperBoundMicrosUsd, "100");
  assert.ok(validateContinuationDecisionV1(decision, input));
});

test("records a not-worthwhile decision and the exact no-gain reason", () => {
  const input = inputFor({ lowerBoundUtilityGainPpm: 0 });
  const decision = chooseContinuationV1(input);
  assert.equal(decision?.status, "stop");
  assert.equal(decision?.reasonCode, "NO_POSITIVE_SUPPORTED_GAIN");
  assert.deepEqual(decision?.rejectedActions, [{ actionId: "action.primary", codes: ["NO_POSITIVE_GAIN"] }]);
  assert.ok(validateContinuationDecisionV1(decision, input));
});

test("records a direct no-amplification choice when no optional action is proposed", () => {
  const input = inputFor({ actions: false });
  const decision = chooseContinuationV1(input);
  assert.equal(decision?.status, "stop");
  assert.equal(decision?.reasonCode, "NO_FEASIBLE_CONTINUATION");
  assert.deepEqual(decision?.rejectedActions, []);
  assert.ok(validateContinuationDecisionV1(decision, input));
});

test("does not approve a structurally valid plan node without a serving worker handler", () => {
  const input = inputFor({ kind: "verify" });
  const decision = chooseContinuationV1(input);
  assert.equal(decision?.status, "stop");
  assert.equal(decision?.reasonCode, "NO_FEASIBLE_CONTINUATION");
  assert.deepEqual(decision?.rejectedActions, [{ actionId: "action.primary", codes: ["HANDLER_UNAVAILABLE"] }]);
  assert.ok(validateContinuationDecisionV1(decision, input));
});

test("does not treat an unknown cost component as zero", () => {
  const input = inputFor({ cost: null });
  const decision = chooseContinuationV1(input);
  assert.equal(decision?.status, "stop");
  assert.equal(decision?.reasonCode, "NO_FEASIBLE_CONTINUATION");
  assert.deepEqual(decision?.rejectedActions, [{ actionId: "action.primary", codes: ["COST_UNKNOWN"] }]);
});
