import assert from "node:assert/strict";
import test from "node:test";
import { digestEvaluationTrialGridV1, reconcileEvaluationCostCellV1,
  allocateEvaluationSharedCostPoolV1, verifyEvaluationSharedCostPoolAllocationV1,
  joinEvaluationCostStudyV1 } from "../dist/costs.js";

const digest = "a".repeat(64);
const uuid = (tail) => "00000000-0000-4000-8000-" + String(tail).padStart(12, "0");
const trial = (arm) => ({ tenantId: uuid(1), studyId: uuid(2), taskRevision: digest, replicate: 0, scenario: "scenario.v1", arm });

function posting(trialKey, sourceKey, amount, overrides = {}) {
  return {
    trial: trialKey,
    sourceKey,
    attemptId: uuid(10),
    rate: digest,
    sku: "provider.input_tokens",
    nativeQuantity: "1",
    usdMicros: amount,
    ledger: "serving",
    adjustsSourceKey: null,
    ...overrides,
  };
}

function receipt(trialKey, sourceKeys, suspense = []) {
  return {
    trial: trialKey,
    status: suspense.length === 0 ? "reconciled" : "bounded_suspense",
    evidenceDigest: digest,
    expectedSourceKeys: [...sourceKeys].sort(),
    suspense,
  };
}

test("reconciles exact microdollars, linked corrections, and separate ledgers", () => {
  const key = trial("baseline");
  const original = posting(key, "billing.original", "90071992547409931234");
  const correction = posting(key, "billing.correction", "-34", {
    nativeQuantity: "-0.1",
    adjustsSourceKey: "billing.original",
  });
  const audit = posting(key, "verifier.invoice", "12", {
    attemptId: null,
    ledger: "qualification",
  });
  const result = reconcileEvaluationCostCellV1({
    schemaVersion: 1,
    trial: key,
    postings: [original, correction, audit],
    receipt: receipt(key, ["billing.original", "billing.correction", "verifier.invoice"]),
  });
  assert.equal(result.servingKnownMicros, "90071992547409931200");
  assert.equal(result.servingLowerMicros, result.servingKnownMicros);
  assert.equal(result.servingUpperMicros, result.servingKnownMicros);
  assert.equal(result.qualificationMicros, "12");
  assert.equal(result.qualificationLowerMicros, "12");
  assert.equal(result.qualificationUpperMicros, "12");
  assert.equal(result.status, "reconciled");
});

test("keeps unresolved receipts as explicit conservative lower and upper bounds", () => {
  const key = trial("candidate");
  const result = reconcileEvaluationCostCellV1({
    schemaVersion: 1,
    trial: key,
    postings: [posting(key, "known.charge", "5")],
    receipt: receipt(key, ["known.charge", "unknown.charge"], [{
      sourceKey: "unknown.charge",
      attemptId: null,
      ledger: "serving",
      lowerMicros: "7",
      upperMicros: "19",
    }]),
  });
  assert.equal(result.servingKnownMicros, "5");
  assert.equal(result.servingLowerMicros, "12");
  assert.equal(result.servingUpperMicros, "24");
  assert.equal(result.suspenseSourceCount, 1);
  assert.equal(result.status, "bounded_suspense");
});

test("rejects duplicate, missing, orphaned, and cross-attempt cost sources", () => {
  const key = trial("baseline");
  const original = posting(key, "billing.original", "10");
  const base = { schemaVersion: 1, trial: key, postings: [original], receipt: receipt(key, ["billing.original"]) };
  assert.equal(reconcileEvaluationCostCellV1({ ...base, postings: [original, original] }), null);
  assert.equal(reconcileEvaluationCostCellV1({ ...base, receipt: receipt(key, ["missing.source"]) }), null);
  assert.equal(reconcileEvaluationCostCellV1({ ...base, postings: [posting(key, "orphan.adjustment", "-2", {
    nativeQuantity: "-1", adjustsSourceKey: "absent.source",
  })], receipt: receipt(key, ["orphan.adjustment"]) }), null);
  assert.equal(reconcileEvaluationCostCellV1({ ...base, postings: [
    original,
    posting(key, "wrong.attempt.adjustment", "-2", {
      nativeQuantity: "-1", adjustsSourceKey: "billing.original", attemptId: uuid(11),
    }),
  ], receipt: receipt(key, ["billing.original", "wrong.attempt.adjustment"]) }), null);
});

test("allocates shared integer micros exactly with stable largest-remainder ties and replay", () => {
  const baseline = trial("baseline");
  const candidate = trial("candidate");
  const unitId = uuid(3);
  const rows = [baseline, candidate].map((trialKey) => ({
    trial: trialKey,
    unitId,
    driverUnits: "1",
    driverEvidenceDigest: digest,
  }));
  const input = {
    schemaVersion: 1,
    tenantId: uuid(1),
    studyId: uuid(2),
    assignmentDigest: digest,
    poolId: "shared.pool.v1",
    payerRef: "payer.primary",
    resourceRef: "compute.cluster",
    periodStartUtc: "2026-01-01T00:00:00.000Z",
    periodEndUtc: "2026-02-01T00:00:00.000Z",
    ledger: "serving",
    totalUsdMicros: "1",
    eligibleTrialGridDigest: digestEvaluationTrialGridV1([baseline, candidate]),
    scopeDigest: digest,
    driverRevision: "driver.cpu_seconds.v1",
    sourceEvidenceDigest: digest,
    rows,
  };
  const result = allocateEvaluationSharedCostPoolV1(input);
  assert.deepEqual(result.rows.map((row) => [row.trial.arm, row.allocatedUsdMicros]), [["baseline", "1"], ["candidate", "0"]]);
  assert.equal(result.rows.reduce((sum, row) => sum + BigInt(row.allocatedUsdMicros), 0n).toString(), "1");
  assert.equal(verifyEvaluationSharedCostPoolAllocationV1(input, result), true);
  const tampered = { ...result, rows: result.rows.map((row, index) => index === 0 ? { ...row, allocatedUsdMicros: "0" } : row) };
  assert.equal(verifyEvaluationSharedCostPoolAllocationV1(input, tampered), false);
});

test("joins complete paired cost cells and rejects an incomplete trial grid", () => {
  const trials = [trial("baseline"), trial("candidate")];
  const cells = trials.map((trialKey, index) => reconcileEvaluationCostCellV1({
    schemaVersion: 1,
    trial: trialKey,
    postings: [posting(trialKey, `billing.${trialKey.arm}`, index === 0 ? "101" : "80")],
    receipt: receipt(trialKey, [`billing.${trialKey.arm}`]),
  }));
  const input = {
    schemaVersion: 1,
    armIds: ["baseline", "candidate"],
    frozenAssignmentDigest: digest,
    frozenTrialGridDigest: digestEvaluationTrialGridV1(trials),
    assignedTrials: trials,
    costCells: cells,
  };
  const result = joinEvaluationCostStudyV1(input);
  assert.equal(result.armTotals.find((arm) => arm.armId === "baseline").servingKnownMicros, "101");
  assert.equal(result.armTotals.find((arm) => arm.armId === "candidate").servingKnownMicros, "80");
  assert.equal(result.pairedBlockCount, 1);
  assert.equal(result.interpretation, "descriptive_unweighted_totals_only");
  assert.equal(joinEvaluationCostStudyV1({ ...input, costCells: cells.slice(0, 1) }), null);
  assert.equal(joinEvaluationCostStudyV1({ ...input, frozenTrialGridDigest: "f".repeat(64) }), null);
});
