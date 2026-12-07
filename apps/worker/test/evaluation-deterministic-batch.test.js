import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { evaluationGatesMatchPinnedPlanV1, evaluationSubjectMatchesPinnedPlanV1 }
  from "../dist/evaluation-deterministic-batch.js";

const intakeDigest = "1".repeat(64);
const scopeDigest = "2".repeat(64);

function planCandidate() {
  const body = {
    schemaVersion: 1,
    mode: "work",
    lane: "noitra",
    intakeDigest,
    assessmentDigest: "3".repeat(64),
    contextPackDigest: "4".repeat(64),
    scopeDigest,
    policyRevision: "policy.v1",
    recipeCatalogRevision: "recipes.v1",
    recipeRevision: "direct.v1",
    templateId: "direct",
    templateRevision: "1",
    strategy: "direct",
    nodes: [{
      id: "generate.01",
      kind: "generate",
      recipeStepRef: "direct.v1@generate",
      objectiveIds: ["objective.answer"],
      deliverableIds: ["deliverable.answer"],
      dependsOn: [],
      inputs: [{ kind: "task", intakeDigest }],
      outputs: [{ port: "answer", schemaRef: "text.v1" }],
      capabilityRequirementIds: [],
      requiredGateIds: [],
      limits: { maxMaterializedBytes: 4096, maxOutputTokens: 1024, maxDispatches: 1, maxAttempts: 1, maxWallMs: 30000 },
      required: true,
    }],
    finalPorts: [{ deliverableId: "deliverable.answer", nodeId: "generate.01", port: "answer" }],
    mandatoryChecks: [],
    continuedObjectiveIds: ["objective.answer"],
    omittedObjectiveIds: [],
  };
  return { schemaVersion: 1, digest: digestJson(body), body,
    resourceUpperBound: { maxMaterializedBytes: 4096, maxOutputTokens: 1024, maxDispatchAttempts: 1, maxWallMs: 30000 } };
}

function planWithRequiredCheck() {
  const candidate = planCandidate();
  const verifyNode = {
    id: "verify.01",
    kind: "verify",
    recipeStepRef: "direct.v1@verify",
    objectiveIds: ["objective.answer"],
    deliverableIds: ["deliverable.answer"],
    dependsOn: ["generate.01"],
    inputs: [{ kind: "edge", producerId: "generate.01", port: "answer", schemaRef: "text.v1" }],
    outputs: [{ port: "receipt", schemaRef: "verification.receipt.v1" }],
    capabilityRequirementIds: [],
    requiredGateIds: ["gate.output_length"],
    limits: { maxMaterializedBytes: 4096, maxOutputTokens: 0, maxDispatches: 0, maxAttempts: 1, maxWallMs: 30000 },
    required: true,
  };
  candidate.body.nodes.push(verifyNode);
  candidate.body.mandatoryChecks = [{ gateId: "gate.output_length", nodeId: "verify.01", targetIds: ["generate.01"] }];
  candidate.body.evaluationProfile = { evaluationPolicyRevision: "evaluation.policy.v1",
    rubricDigest: "9".repeat(64), policyDigest: "a".repeat(64),
    gates: [{ gateId: "gate.output_length", verifierId: "verifier.bounded_count.v1",
      verifierRevision: "verifier.bounded_count.v1", objectiveIds: ["objective.answer"] }] };
  candidate.digest = digestJson(candidate.body);
  return candidate;
}

function mandatoryGate(targetArtifactDigest = "8".repeat(64)) {
  return {
    gateId: "gate.output_length",
    gateRevision: "v1",
    obligationIds: ["obligation.output_length"],
    targetArtifactDigest,
    verifierRevision: "verifier.bounded_count.v1",
    independencePolicyRevision: null,
    mandatory: true,
    applicability: "applicable",
    applicabilityEvidenceDigest: null,
  };
}

test("deterministic evaluation subject must match the pinned plan intake and scope", () => {
  assert.equal(evaluationSubjectMatchesPinnedPlanV1(planCandidate(), intakeDigest, scopeDigest), true);
});

test("rejects an evaluation request for a different original intake", () => {
  assert.equal(evaluationSubjectMatchesPinnedPlanV1(planCandidate(), "5".repeat(64), scopeDigest), false);
});

test("rejects an evaluation request for a different authorized scope", () => {
  assert.equal(evaluationSubjectMatchesPinnedPlanV1(planCandidate(), intakeDigest, "6".repeat(64)), false);
});

test("rejects a plan whose body no longer matches its immutable digest", () => {
  const candidate = planCandidate();
  candidate.body.scopeDigest = "7".repeat(64);
  assert.equal(evaluationSubjectMatchesPinnedPlanV1(candidate, intakeDigest, scopeDigest), false);
});

test("requires every mandatory candidate gate to match its plan verifier node", () => {
  assert.equal(evaluationGatesMatchPinnedPlanV1(planWithRequiredCheck(), "generate.01", [mandatoryGate()]), true);
});

test("rejects an omitted mandatory candidate gate", () => {
  assert.equal(evaluationGatesMatchPinnedPlanV1(planWithRequiredCheck(), "generate.01", []), false);
});

test("rejects a required gate whose plan check targets another output node", () => {
  assert.equal(evaluationGatesMatchPinnedPlanV1(planWithRequiredCheck(), "other.output", [mandatoryGate()]), false);
});

test("does not treat a single artifact check as a multi-artifact verification", () => {
  const candidate = planWithRequiredCheck();
  candidate.body.mandatoryChecks[0].targetIds.push("generate.02");
  candidate.body.mandatoryChecks[0].targetIds.sort();
  candidate.digest = digestJson(candidate.body);
  assert.equal(evaluationGatesMatchPinnedPlanV1(candidate, "generate.01", [mandatoryGate()]), false);
});
