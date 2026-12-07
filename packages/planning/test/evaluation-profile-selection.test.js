import assert from "node:assert/strict";
import test from "node:test";
import { resolveEvaluationProfileForAssessmentV1 } from "../dist/evaluation-profile.js";

const assessment = {
  body: {
    decision: { kind: "proceed", allowedIds: ["objective_a"] },
    risk: { maximumTier: "R2", requiredGateIds: ["gate.answer"] },
    objectives: [
      {
        id: "objective_a",
        family: "analyze",
        secondaryFamilies: ["explain"],
        deliverables: [{ id: "answer_a", required: true }],
      },
    ],
  },
};
const contextPack = { body: { admittedObjectiveIds: ["objective_a"] } };
const selector = {
  schemaVersion: 1,
  profiles: [
    {
      selectorId: "analysis-answer-r2-v1",
      riskTiers: ["R2"],
      taskFamilies: ["analyze", "explain"],
      requiredGateIds: ["gate.answer"],
      evaluationPolicyRevision: "evaluation-policy.v1",
      rubricDigest: "a".repeat(64),
      policyDigest: "b".repeat(64),
      gates: [
        {
          gateId: "gate.answer",
          verifierId: "verifier.exact",
          verifierRevision: "1.0.0",
          objectiveFamilies: ["analyze"],
        },
      ],
    },
  ],
};

test("selects one exact approved risk/family/gate profile and derives current objective IDs", () => {
  const result = resolveEvaluationProfileForAssessmentV1({ selection: selector, assessment, contextPack });
  assert.deepEqual(result, {
    ok: true,
    profile: {
      evaluationPolicyRevision: "evaluation-policy.v1",
      rubricDigest: "a".repeat(64),
      policyDigest: "b".repeat(64),
      gates: [
        {
          gateId: "gate.answer",
          verifierId: "verifier.exact",
          verifierRevision: "1.0.0",
          objectiveIds: ["objective_a"],
        },
      ],
    },
  });
});

test("does not select a profile when family, risk, or required gates differ", () => {
  const wrongFamily = structuredClone(selector);
  wrongFamily.profiles[0].taskFamilies = ["analyze"];
  assert.deepEqual(resolveEvaluationProfileForAssessmentV1({ selection: wrongFamily, assessment, contextPack }), {
    ok: false,
    reason: "EVALUATION_PROFILE_UNAVAILABLE",
  });

  const wrongRisk = structuredClone(selector);
  wrongRisk.profiles[0].riskTiers = ["R1"];
  assert.deepEqual(resolveEvaluationProfileForAssessmentV1({ selection: wrongRisk, assessment, contextPack }), {
    ok: false,
    reason: "EVALUATION_PROFILE_UNAVAILABLE",
  });

  const wrongGate = structuredClone(selector);
  wrongGate.profiles[0].requiredGateIds = ["gate.other"];
  wrongGate.profiles[0].gates[0].gateId = "gate.other";
  assert.deepEqual(resolveEvaluationProfileForAssessmentV1({ selection: wrongGate, assessment, contextPack }), {
    ok: false,
    reason: "EVALUATION_PROFILE_UNAVAILABLE",
  });
});

test("rejects ambiguity and gates with no admitted required deliverable", () => {
  const overlapping = structuredClone(selector);
  overlapping.profiles.push({ ...structuredClone(selector.profiles[0]), selectorId: "analysis-answer-r2-v2" });
  assert.deepEqual(resolveEvaluationProfileForAssessmentV1({ selection: overlapping, assessment, contextPack }), {
    ok: false,
    reason: "EVALUATION_PROFILE_INVALID",
  });

  const noDeliverable = structuredClone(assessment);
  noDeliverable.body.objectives[0].deliverables[0].required = false;
  assert.deepEqual(
    resolveEvaluationProfileForAssessmentV1({ selection: selector, assessment: noDeliverable, contextPack }),
    { ok: false, reason: "EVALUATION_PROFILE_INVALID" },
  );
});

test("keeps missing approved configuration unavailable and rejects out-of-scope direct pins", () => {
  assert.deepEqual(resolveEvaluationProfileForAssessmentV1({ selection: null, assessment, contextPack }), {
    ok: true,
    profile: null,
  });
  const directPin = {
    evaluationPolicyRevision: "evaluation-policy.v1",
    rubricDigest: "a".repeat(64),
    policyDigest: "b".repeat(64),
    gates: [
      { gateId: "gate.answer", verifierId: "verifier.exact", verifierRevision: "1.0.0", objectiveIds: ["foreign"] },
    ],
  };
  assert.deepEqual(resolveEvaluationProfileForAssessmentV1({ selection: directPin, assessment, contextPack }), {
    ok: false,
    reason: "EVALUATION_PROFILE_INVALID",
  });
});
