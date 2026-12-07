import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { applyRepairTextPatchV1 } from "./dist/text-patch.js";
import { assessRepairStopConditionsV1, verifyRepairStopAssessmentV1 } from "./dist/stop.js";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(sourceText = "Alpha: 1\nBeta: 2") {
  const source = new TextEncoder().encode(sourceText);
  const sourceDigest = sha(source);
  const startByte = sourceText.indexOf("1");
  const endByte = startByte + 1;
  const spanDigest = sha(source.subarray(startByte, endByte));
  const replacementBytes = new TextEncoder().encode("10");
  const planBody = {
    schemaVersion: 1,
    workspaceId: "00000000-0000-4000-8000-000000000001",
    runId: "00000000-0000-4000-8000-000000000002",
    stageGeneration: 1,
    lane: "noitra",
    round: 1,
    intakeDigest: "a".repeat(64),
    assessmentDigest: "b".repeat(64),
    scopeDigest: "c".repeat(64),
    subjectDigest: "d".repeat(64),
    evaluationDigest: "e".repeat(64),
    predecessorPlanDigest: "f".repeat(64),
    predecessorBindingDigest: "1".repeat(64),
    repairPolicyRevision: "repair.policy.v1",
    recipeRevision: "repair.recipe.v1",
    failureFingerprint: "2".repeat(64),
    actions: [{
      operationId: "text.patch.v1",
      targetNodeId: "node.answer",
      targetArtifactDigest: sourceDigest,
      defectIds: ["defect.numeric"],
      allowedObjectiveIds: ["objective.answer"],
      allowedEvidenceRefs: ["evidence.answer"],
      editConstraintRef: "constraint.answer",
      requiredFreshGateIds: ["gate.answer"],
    }],
    invalidateNodeIds: ["node.answer"],
    invalidateGateIds: ["gate.answer"],
    reuseArtifactDigests: [],
    reuseArtifacts: [],
    allowanceRefs: ["allowance.repair"],
    deadlineUtc: "2026-12-07T00:00:00.000Z",
  };
  const repairPlan = { schemaVersion: 1, body: planBody, digest: digestJson(planBody) };
  const constraint = {
    schemaVersion: 1,
    constraintRef: "constraint.answer",
    repairPlanDigest: repairPlan.digest,
    operationId: "text.patch.v1",
    operationKind: "deterministic_local",
    targetNodeId: "node.answer",
    targetArtifactDigest: sourceDigest,
    maxOutputBytes: 128,
    permittedEdits: [{ startByte, endByte, expectedSpanSha256: spanDigest,
      allowedReplacementSha256: [sha(replacementBytes)] }],
  };
  return { source, sourceDigest, startByte, endByte, spanDigest, repairPlan, constraint };
}

function patchInput(fixture, overrides = {}) {
  return {
    edits: [{ startByte: fixture.startByte, endByte: fixture.endByte,
      expectedSpanSha256: fixture.spanDigest, replacementText: "10" }],
    maxOutputBytes: 128,
    authorization: {
      repairPlan: fixture.repairPlan,
      targetNodeId: "node.answer",
      targetArtifactDigest: fixture.sourceDigest,
      constraint: fixture.constraint,
    },
    ...overrides,
  };
}

test("applies only the exact authorized patch and binds the resulting bytes", () => {
  const input = fixture();
  const result = applyRepairTextPatchV1(input.source, patchInput(input));
  assert.equal(result.status, "applied");
  assert.equal(new TextDecoder().decode(result.bytes), "Alpha: 10\nBeta: 2");
  assert.equal(result.sourceSha256, input.sourceDigest);
  assert.equal(result.sha256, sha(result.bytes));
  assert.equal(result.byteLength, result.bytes.byteLength);
  assert.match(result.editManifestDigest, /^[0-9a-f]{64}$/u);
});

test("rejects a replacement not present in the source-backed allowlist", () => {
  const input = fixture();
  const result = applyRepairTextPatchV1(input.source, patchInput(input, {
    edits: [{ startByte: input.startByte, endByte: input.endByte,
      expectedSpanSha256: input.spanDigest, replacementText: "999" }],
  }));
  assert.deepEqual(result, { status: "rejected", reason: "EDIT_NOT_AUTHORIZED" });
});

test("rejects altered repair plans, stale targets, and span digest drift", () => {
  const input = fixture();
  const alteredPlan = { ...input.repairPlan, body: { ...input.repairPlan.body, round: 2 } };
  const badPlan = applyRepairTextPatchV1(input.source, patchInput(input, {
    authorization: { ...patchInput(input).authorization, repairPlan: alteredPlan },
  }));
  assert.deepEqual(badPlan, { status: "rejected", reason: "AUTHORIZATION_INVALID" });

  const staleTarget = applyRepairTextPatchV1(input.source, patchInput(input, {
    authorization: { ...patchInput(input).authorization, targetArtifactDigest: "9".repeat(64) },
  }));
  assert.deepEqual(staleTarget, { status: "rejected", reason: "AUTHORIZATION_INVALID" });

  const changedSpan = applyRepairTextPatchV1(input.source, patchInput(input, {
    edits: [{ startByte: input.startByte, endByte: input.endByte,
      expectedSpanSha256: "8".repeat(64), replacementText: "10" }],
  }));
  assert.deepEqual(changedSpan, { status: "rejected", reason: "SPAN_DIGEST_MISMATCH" });
});

test("rejects UTF-8 boundary splits, unordered edits, and output-limit overflow", () => {
  const unicode = fixture("😀: 1");
  const unicodeSource = unicode.source;
  const midScalar = unicodeSource.indexOf(0xf0) + 1;
  const invalidBoundary = applyRepairTextPatchV1(unicodeSource, patchInput(unicode, {
    edits: [{ startByte: midScalar, endByte: midScalar + 1,
      expectedSpanSha256: "0".repeat(64), replacementText: "x" }],
  }));
  assert.deepEqual(invalidBoundary, { status: "rejected", reason: "EDIT_BOUNDARY_INVALID" });

  const smallLimit = fixture();
  const validEdit = { startByte: smallLimit.startByte, endByte: smallLimit.endByte,
    expectedSpanSha256: smallLimit.spanDigest, replacementText: "10" };
  const unordered = applyRepairTextPatchV1(smallLimit.source, patchInput(smallLimit, { edits: [validEdit, validEdit] }));
  assert.deepEqual(unordered, { status: "rejected", reason: "EDIT_ORDER_INVALID" });

  const overflow = applyRepairTextPatchV1(smallLimit.source, patchInput(smallLimit, { maxOutputBytes: 10 }));
  assert.deepEqual(overflow, { status: "rejected", reason: "OUTPUT_LIMIT_EXCEEDED" });
});

function stopInput(overrides = {}) {
  return {
    schemaVersion: 1,
    evidenceDigest: "a".repeat(64),
    policyAllowsRepair: true,
    cancelled: false,
    subjectValid: true,
    scopeAvailable: true,
    unresolvedEffect: false,
    awaitingAttemptIds: [],
    roundsUsed: 0,
    roundsCap: 2,
    affectedNodes: 1,
    affectedNodeCap: 4,
    modelSendsUsed: 0,
    modelSendsRequired: 0,
    modelSendsCap: 1,
    evidenceRoundsUsed: 0,
    evidenceRoundsRequired: 0,
    evidenceRoundsCap: 2,
    progressAssessment: null,
    budgetEligible: true,
    deadlineEligible: true,
    verifierAvailable: true,
    eligibleRecipeAvailable: true,
    recipeSelectionDigest: "b".repeat(64),
    budgetAssessmentDigest: "c".repeat(64),
    fallback: null,
    ...overrides,
  };
}

test("repair stop ordering prioritizes policy denial and binds the replayable decision", () => {
  const input = stopInput({ policyAllowsRepair: false, cancelled: true });
  const result = assessRepairStopConditionsV1(input);
  assert.equal(result.status, "stopped");
  assert.equal(result.decision.kind, "stop");
  assert.equal(result.decision.reason, "REPAIR_POLICY_BLOCKED");
  assert.equal(verifyRepairStopAssessmentV1(input, result), true);
  assert.equal(verifyRepairStopAssessmentV1(input, { ...result, evidenceDigest: "d".repeat(64) }), false);
});

test("unresolved provider effects require reconciliation and cannot publish a fallback", () => {
  const attemptId = "00000000-0000-4000-8000-000000000003";
  const input = stopInput({
    unresolvedEffect: true,
    awaitingAttemptIds: [attemptId],
    fallback: { evaluationDigest: "d".repeat(64), authorizationCurrent: true,
      exactScopeMatches: true, currentReceiptsPass: true },
  });
  const result = assessRepairStopConditionsV1(input);
  assert.equal(result.status, "stopped");
  assert.deepEqual(result.decision, { kind: "reconcile", reason: "REPAIR_EFFECT_UNRESOLVED", awaitingAttemptIds: [attemptId] });
});

test("repair exhaustion offers fallback only with current exact-scope passing evidence", () => {
  const allowed = stopInput({ roundsUsed: 2, fallback: { evaluationDigest: "d".repeat(64),
    authorizationCurrent: true, exactScopeMatches: true, currentReceiptsPass: true } });
  const result = assessRepairStopConditionsV1(allowed);
  assert.equal(result.status, "stopped");
  assert.deepEqual(result.decision, { kind: "stop", reason: "REPAIR_EXHAUSTED", fallbackEvaluationDigest: "d".repeat(64) });

  const revokedScope = stopInput({ roundsUsed: 2, fallback: { evaluationDigest: "d".repeat(64),
    authorizationCurrent: true, exactScopeMatches: false, currentReceiptsPass: true } });
  const withheld = assessRepairStopConditionsV1(revokedScope);
  assert.deepEqual(withheld.decision, { kind: "stop", reason: "REPAIR_EXHAUSTED" });
});
