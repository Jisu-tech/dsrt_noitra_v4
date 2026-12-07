import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { createEvaluationAssessmentBootstrapV1 } from "../dist/evaluation-bootstrap.js";

const runId = "00000000-0000-4000-8000-000000000010";
const laneId = "00000000-0000-4000-8000-000000000011";
const attemptId = "00000000-0000-4000-8000-000000000012";
const scopeDigest = "a".repeat(64);
const intakeDigest = "b".repeat(64);
const candidateDigest = "c".repeat(64);
const contentDigest = "d".repeat(64);
const rubricDigest = "e".repeat(64);
const verifierId = "verifier.count.v1";
const verifierRevision = "1.0.0";

function policy(overrides = {}) {
  const body = {
    schemaVersion: 1,
    evaluationPolicyRevision: "evaluation.policy.v1",
    rubricDigest,
    definitions: [{
      gateId: "gate.output_length",
      gateRevision: "gate.output_length.v1",
      obligationIds: ["obligation.output_length"],
      targetKind: "artifact",
      classification: "mandatory",
      conditionalActivationPredicateDigest: null,
      acceptancePredicate: { kind: "bounded_count", revision: "count.v1", configDigest: "f".repeat(64) },
      eligibleVerifierIds: [verifierId],
      independencePolicyRevision: null,
      requiredSourceScopeDigest: scopeDigest,
      resourceLimits: {
        maxWallMs: 1000,
        maxInputBytes: 4096,
        maxOutputBytes: 4096,
        maxAttempts: 1,
        maxCostMicrosUsd: "0",
      },
      failureSemantics: {
        missingEvidence: "insufficient_evidence",
        timeout: "insufficient_evidence",
        malformedVerifierResult: "insufficient_evidence",
      },
    }],
    ...overrides,
  };
  return { ...body, digest: digestJson(body) };
}

function plan(policyValue = policy()) {
  const body = {
    schemaVersion: 1,
    mode: "work",
    lane: "noitra",
    intakeDigest,
    assessmentDigest: "1".repeat(64),
    contextPackDigest: "2".repeat(64),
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
      requiredGateIds: ["gate.output_length"],
      limits: { maxMaterializedBytes: 4096, maxOutputTokens: 1024, maxDispatches: 1, maxAttempts: 1, maxWallMs: 30000 },
      required: true,
    }],
    finalPorts: [{ deliverableId: "deliverable.answer", nodeId: "generate.01", port: "answer" }],
    mandatoryChecks: [{ gateId: "gate.output_length", nodeId: "verify.01", targetIds: ["generate.01"] }],
    evaluationProfile: {
      evaluationPolicyRevision: policyValue.evaluationPolicyRevision,
      rubricDigest: policyValue.rubricDigest,
      policyDigest: policyValue.digest,
      gates: [{ gateId: "gate.output_length", verifierId, verifierRevision, objectiveIds: ["objective.answer"] }],
    },
    continuedObjectiveIds: ["objective.answer"],
    omittedObjectiveIds: [],
  };
  return { schemaVersion: 1, digest: digestJson(body), body,
    resourceUpperBound: { maxMaterializedBytes: 4096, maxOutputTokens: 1024, maxDispatchAttempts: 1, maxWallMs: 30000 } };
}

function handoff(overrides = {}) {
  const body = {
    schemaVersion: 1,
    status: "ready_for_evaluation",
    interpretation: "candidate_integrity_only",
    runId,
    laneId,
    attemptId,
    providerId: "00000000-0000-4000-8000-000000000013",
    modelIdentityId: "00000000-0000-4000-8000-000000000014",
    deploymentRevisionId: "00000000-0000-4000-8000-000000000015",
    adapterRevision: "adapter.v1",
    endpointConfigDigest: "3".repeat(64),
    requestedModelId: "test-model",
    observedModels: [],
    finish: "complete",
    candidateManifestDigest: candidateDigest,
    requestProofDigest: "4".repeat(64),
    contentSha256: contentDigest,
    byteLength: 64,
    declaredMediaType: "text/plain",
    schemaValidation: null,
    settlement: "settled",
    ...overrides,
  };
  return { ...body, digest: digestJson(body) };
}

function create(overrides = {}) {
  const policyValue = overrides.policy ?? policy();
  return createEvaluationAssessmentBootstrapV1({
    coordinates: { runId, laneId, attemptId, stageGeneration: 1 },
    planCandidate: plan(policyValue),
    candidateHandoff: handoff(),
    policy: policyValue,
    ...overrides,
  });
}

test("creates an incomplete seed from exact plan, settled candidate, policy, and verifier pins", () => {
  const result = create();
  assert.equal(result.status, "ready");
  if (result.status !== "ready") return;
  assert.equal(result.input.subjectManifestDigest, handoff().digest);
  assert.equal(result.input.candidateManifestDigest, candidateDigest);
  assert.equal(result.input.gates[0].targetArtifactDigest, contentDigest);
  assert.deepEqual(result.input.receipts, []);
  assert.equal(result.result.overall, "incomplete");
  assert.deepEqual(result.result.reasons, ["MANDATORY_GATE_INSUFFICIENT"]);
});

test("rejects non-settled candidates and candidate identity mismatches", () => {
  assert.deepEqual(create({ candidateHandoff: handoff({ settlement: "pending" }) }), {
    status: "unavailable", reason: "CANDIDATE_NOT_SETTLED",
  });
  assert.deepEqual(create({ candidateHandoff: handoff({ runId: "00000000-0000-4000-8000-000000000099" }) }), {
    status: "unavailable", reason: "CANDIDATE_NOT_SETTLED",
  });
  assert.deepEqual(create({ candidateHandoff: handoff({ attemptId: "00000000-0000-4000-8000-000000000099" }) }), {
    status: "unavailable", reason: "CANDIDATE_NOT_SETTLED",
  });
});

test("rejects policy, scope, verifier, and unsupported-gate mismatches", () => {
  assert.deepEqual(create({ policy: { ...policy(), digest: "9".repeat(64) } }), {
    status: "unavailable", reason: "POLICY_INVALID",
  });

  const wrongScope = policy();
  wrongScope.definitions[0].requiredSourceScopeDigest = "8".repeat(64);
  const { digest: _digest, ...wrongScopeBody } = wrongScope;
  wrongScope.digest = digestJson(wrongScopeBody);
  assert.deepEqual(create({ policy: wrongScope }), {
    status: "unavailable", reason: "GATE_SCOPE_MISMATCH",
  });

  const conditional = policy();
  conditional.definitions[0].classification = "conditional";
  conditional.definitions[0].conditionalActivationPredicateDigest = "7".repeat(64);
  const { digest: _conditionalDigest, ...conditionalBody } = conditional;
  conditional.digest = digestJson(conditionalBody);
  assert.deepEqual(create({ policy: conditional }), {
    status: "unavailable", reason: "GATE_KIND_UNSUPPORTED",
  });
});

test("allows a structured candidate only when a mandatory source-span gate is pinned", () => {
  const sourceSpanPolicy = policy({ definitions: [{
    ...policy().definitions[0],
    acceptancePredicate: { kind: "source_span_linkage", revision: "source_span.v1", configDigest: "6".repeat(64) },
  }] });
  const structuredCandidate = handoff({
    declaredMediaType: "application/json",
    schemaValidation: {
      schemaDigest: "7".repeat(64), validatorRevision: "noitra-ajv-draft07-8.20.0-v2",
      validatedContentSha256: contentDigest, verdict: "pass",
    },
  });
  const accepted = create({ policy: sourceSpanPolicy, candidateHandoff: structuredCandidate });
  assert.equal(accepted.status, "ready");
  if (accepted.status === "ready") assert.equal(accepted.input.gates[0].targetArtifactDigest, contentDigest);

  const rejected = create({ candidateHandoff: structuredCandidate });
  assert.deepEqual(rejected, { status: "unavailable", reason: "GATE_KIND_UNSUPPORTED" });
});
