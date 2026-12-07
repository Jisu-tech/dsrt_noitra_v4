import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { reconcileEvaluationCostCellV1, digestEvaluationTrialGridV1 } from "../dist/costs.js";
import { analyzeRegisteredGuardrailsV1, digestRegisteredGuardrailSetV1 } from "../dist/registered-guardrails.js";
import { analyzeEvidenceBoundPairedPsuBootstrapV1, verifyEvidenceBoundPairedPsuBootstrapV1 } from "../dist/paired-bootstrap.js";

const digest = "a".repeat(64);
const uuid = (tail) => "00000000-0000-4000-8000-" + String(tail).padStart(12, "0");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const studyId = uuid(1);
const claimSlotId = "claim.quality_cost.v1";
const manifestDigest = digestJson({ studyId, claimSlotId, revision: 1 });
const candidateArmId = "amplified";
const controlArmId = "baseline";
const seed = Uint8Array.from({ length: 32 }, (_, index) => index);

function gateEvidence(gateId) {
  const registration = {
    schemaVersion: 1,
    studyId,
    claimSlotId,
    manifestDigest,
    registrationDigest: digest,
    familyClaimCount: 1,
    requirements: [{
      gateId,
      populationDigest: digest,
      boundSide: "upper",
      threshold: 1,
      strict: false,
      alpha: 0.05,
      minimumIndependentUnitCount: 2,
      boundMethodRevision: "method.exact.v1",
    }],
    findings: [{
      gateId,
      populationDigest: digest,
      evidenceDigest: digest,
      independentUnitCount: 10,
      boundMethodRevision: "method.exact.v1",
      alpha: 0.05,
      status: "measured",
      lowerBound: 0,
      upperBound: 0,
    }],
  };
  registration.registrationDigest = digestRegisteredGuardrailSetV1(registration);
  const result = analyzeRegisteredGuardrailsV1(registration);
  assert.equal(result.decision, "PASS");
  return { registration, result };
}

function createInput({ unresolvedGrade = false, samplingDesign = "uniform_psu_with_replacement_like" } = {}) {
  const gradeUnits = [];
  const costCells = [];
  const trials = [];
  for (let index = 0; index < 10; index += 1) {
    const psuId = `psu.${String(index + 1).padStart(2, "0")}`;
    const taskRevision = sha(`task-revision-${index}`);
    const taskKey = sha(`task-key-${index}`);
    const unitId = uuid(index + 20);
    const arms = [candidateArmId, controlArmId].map((armId) => ({
      tenantId: uuid(100),
      studyId,
      taskRevision,
      replicate: 0,
      scenario: "scenario.default",
      arm: armId,
    }));
    trials.push(...arms);
    gradeUnits.push({
      unitId,
      taskKey,
      replicateOrdinal: 1,
      psuId,
      stratumId: "stratum.main",
      samplingWeight: 1,
      arms: arms.map((trial, armIndex) => ({
        trial,
        qualityLower: unresolvedGrade && index === 0 && armIndex === 0 ? 0 : armIndex === 0 ? 0.9 : 0.8,
        qualityUpper: unresolvedGrade && index === 0 && armIndex === 0 ? 1 : armIndex === 0 ? 0.9 : 0.8,
        gradeStatus: unresolvedGrade && index === 0 && armIndex === 0 ? "unresolved" : "scored",
      })),
    });
    for (let armIndex = 0; armIndex < arms.length; armIndex += 1) {
      const trial = arms[armIndex];
      const sourceKey = `charge.${psuId}.${trial.arm}`;
      const posting = {
        trial,
        sourceKey,
        attemptId: uuid(index + 200),
        rate: digest,
        sku: "provider.tokens",
        nativeQuantity: "1",
        usdMicros: armIndex === 0 ? "50" : "100",
        ledger: "serving",
        adjustsSourceKey: null,
      };
      const cell = reconcileEvaluationCostCellV1({
        schemaVersion: 1,
        trial,
        postings: [posting],
        receipt: {
          trial,
          status: "reconciled",
          evidenceDigest: digest,
          expectedSourceKeys: [sourceKey],
          suspense: [],
        },
      });
      assert.ok(cell);
      costCells.push(cell);
    }
  }
  const expectedTrialGridDigest = digestEvaluationTrialGridV1(trials);
  return {
    schemaVersion: 1,
    studyId,
    claimSlotId,
    assignmentDigest: digestJson({ studyId, assignment: "fixture-seed-committed" }),
    manifestDigest,
    samplingDesign,
    gradeSamplingDesign: "full_frame_census",
    maximumSamplingFraction: 0.05,
    candidateArmId,
    controlArmId,
    familyClaimCount: 1,
    alphaClaim: 0.05,
    drawCount: 20_000,
    qualityThreshold: 0.02,
    savingsThreshold: 0.4,
    serviceAndHarmEvidence: gateEvidence("gate.service_harm"),
    powerAndCoverageEvidence: gateEvidence("gate.power_coverage"),
    independentGradeEvidence: gateEvidence("gate.independent_grade"),
    strata: [{ stratumId: "stratum.main", targetShare: 1, framePsuCount: 200, minimumIndependentPsuCount: 2 }],
    registeredPools: [],
    expectedTrialGridDigest,
    gradeUnits,
    costCells,
  };
}

test("paired PSU bootstrap is deterministic, replays, and keeps decisions stable after doubling draws", () => {
  const input = createInput();
  const result = analyzeEvidenceBoundPairedPsuBootstrapV1(input, seed);
  assert.ok(result);
  assert.equal(result.decision, "PASS");
  assert.equal(result.primaryDecision, "PASS");
  assert.equal(result.doubledDecision, "PASS");
  assert.equal(result.decisionStability, "stable");
  assert.equal(result.primary.validDraws, 20_000);
  assert.equal(result.doubled.validDraws, 40_000);
  assert.ok(Math.abs(result.pointEstimate.deltaQuality - 0.1) < 1e-12);
  assert.equal(result.pointEstimate.savings, 0.5);
  assert.equal(verifyEvidenceBoundPairedPsuBootstrapV1(input, result, seed), true);
  assert.equal(verifyEvidenceBoundPairedPsuBootstrapV1(input, result, new Uint8Array(32).fill(9)), false);
});

test("an unresolved grade retains the full adverse interval and cannot produce a PASS", () => {
  const result = analyzeEvidenceBoundPairedPsuBootstrapV1(createInput({ unresolvedGrade: true }), seed);
  assert.ok(result);
  assert.equal(result.pointEstimate.deltaQuality, null);
  assert.notEqual(result.decision, "PASS");
});

test("unsupported designs are explicitly inconclusive rather than approximated", () => {
  const result = analyzeEvidenceBoundPairedPsuBootstrapV1(createInput({ samplingDesign: "fixed_synthetic_frame" }), seed);
  assert.ok(result);
  assert.equal(result.decision, "INCONCLUSIVE");
  assert.equal(result.primary.validDraws, 0);
  assert.ok(result.reasonCodes.includes("SAMPLING_DESIGN_UNSUPPORTED"));
});

test("evidence-bound bootstrap rejects incomplete, duplicate, or cross-arm cost evidence", () => {
  const missingCost = createInput();
  missingCost.costCells.pop();
  assert.equal(analyzeEvidenceBoundPairedPsuBootstrapV1(missingCost, seed), null,
    "every frozen assigned arm must have exactly one reconciled cost cell");

  const duplicateCost = createInput();
  duplicateCost.costCells.push(structuredClone(duplicateCost.costCells[0]));
  assert.equal(analyzeEvidenceBoundPairedPsuBootstrapV1(duplicateCost, seed), null,
    "duplicate cost evidence for one assigned arm must not be counted twice");

  const crossArmCost = createInput();
  crossArmCost.costCells[0].trial = { ...crossArmCost.costCells[0].trial, arm: "unregistered-arm" };
  assert.equal(analyzeEvidenceBoundPairedPsuBootstrapV1(crossArmCost, seed), null,
    "cost evidence must bind the exact paired arm, not merely the task block");
});

test("evidence-bound bootstrap rejects grade mutations outside the frozen trial grid", () => {
  const input = createInput();
  input.gradeUnits[0].arms[0].trial = { ...input.gradeUnits[0].arms[0].trial, scenario: "scenario.changed" };
  assert.equal(analyzeEvidenceBoundPairedPsuBootstrapV1(input, seed), null,
    "mutated grade assignment must fail the frozen trial grid digest");
});
