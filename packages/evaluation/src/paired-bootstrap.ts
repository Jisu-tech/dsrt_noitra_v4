import { createHmac, randomBytes } from "node:crypto";
import { digestJson } from "@noitra/admission";
import { z } from "zod";
import {
  EvaluationCostCellResultV1,
  EvaluationPairedBootstrapInputBodyV1,
  EvaluationPairedBootstrapInputV1,
  EvaluationPairedBootstrapResultV1,
  type EvaluationPairedBootstrapInput,
  type EvaluationPairedBootstrapResult,
} from "@noitra/contracts/v1";
import { digestEvaluationTrialGridV1 } from "./costs.js";
import { verifyRegisteredGuardrailsV1 } from "./registered-guardrails.js";
import { bindEvaluationCostsToBootstrapUnitsV1, EvaluationBootstrapCostBindingInputSchemaV1 } from "./bootstrap-cost-binding.js";

const SEED_DOMAIN = "DSRT-NOITRA-N4-N4-16-PAIRED-BOOTSTRAP-SEED-V1";
const STREAM_DOMAIN = "DSRT-NOITRA-N4-N4-16-PAIRED-BOOTSTRAP-DRAW-V1";
const MAX_SAFE_MICROS = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SELECTION_WORK = 250_000_000;

type TaskValue = {
  taskKey: string;
  psuId: string;
  stratumId: string;
  samplingWeight: number;
  qualityLower: Record<string, number>;
  qualityUpper: Record<string, number>;
  servingCostLower: Record<string, number>;
  servingCostUpper: Record<string, number>;
  exactCost: boolean;
};
type PreparedStratum = {
  stratumId: string;
  targetShare: number;
  minimumIndependentPsuCount: number;
  psus: Map<string, TaskValue[]>;
};
type PreparedInput = {
  strata: PreparedStratum[];
  support: Array<{ stratumId: string; framePsuCount: number; independentPsuCount: number; samplingFraction: number; minimumRequired: number }>;
  taskValues: TaskValue[];
  samplingFractionFailed: boolean;
};
type Metrics = {
  deltaQualityLower: number;
  deltaQualityUpper: number;
  deltaQualityPrimary: number;
  savingsLower: number | null;
  savingsUpper: number | null;
  savingsPrimary: number | null;
};
type DrawSummary = EvaluationPairedBootstrapResult["primary"];

export function createEvaluationBootstrapSeedV1(): Uint8Array { return randomBytes(32); }

const EvidenceBoundBootstrapInputV1 = EvaluationPairedBootstrapInputBodyV1
  .omit({ trialGridDigest: true, gradesDigest: true, costsDigest: true, units: true })
  .extend({
    expectedTrialGridDigest: EvaluationBootstrapCostBindingInputSchemaV1.shape.expectedTrialGridDigest,
    gradeUnits: EvaluationBootstrapCostBindingInputSchemaV1.shape.gradeUnits,
    costCells: z.array(EvaluationCostCellResultV1).min(2).max(100_000),
  });
export type EvaluationEvidenceBoundPairedBootstrapInputV1 = z.input<typeof EvidenceBoundBootstrapInputV1>;

/** Compose evidence records into the paired bootstrap without caller-built cost arrays or digests. */
export function analyzeEvidenceBoundPairedPsuBootstrapV1(inputValue: unknown, secretSeed: Uint8Array): EvaluationPairedBootstrapResult | null {
  const boundInput = bindEvidenceBoundBootstrapInputV1(inputValue);
  if (!boundInput) return null;
  return analyzePairedPsuBootstrapV1(boundInput, secretSeed);
}

/** Replay and verify a paired-bootstrap result from the same evidence-bound input contract. */
export function verifyEvidenceBoundPairedPsuBootstrapV1(inputValue: unknown, resultValue: unknown, revealedSeed: Uint8Array): boolean {
  const stored = EvaluationPairedBootstrapResultV1.safeParse(resultValue);
  if (!stored.success || !validBootstrapSeed(revealedSeed)) return false;
  const boundInput = bindEvidenceBoundBootstrapInputV1(inputValue);
  if (!boundInput) return false;
  const inputDigest = digestJson(boundInput);
  const expectedSeedCommitment = hmacHex(
    revealedSeed, SEED_DOMAIN, boundInput.studyId, boundInput.claimSlotId, inputDigest,
  );
  if (expectedSeedCommitment !== stored.data.seedCommitment) return false;
  const replayed = analyzePairedPsuBootstrapV1(boundInput, revealedSeed);
  return replayed !== null && digestJson(replayed) === digestJson(stored.data);
}

function bindEvidenceBoundBootstrapInputV1(inputValue: unknown): EvaluationPairedBootstrapInput | null {
  const parsed = EvidenceBoundBootstrapInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const { expectedTrialGridDigest, gradeUnits, costCells, ...base } = parsed.data;
  const bound = bindEvaluationCostsToBootstrapUnitsV1({
    schemaVersion: 1,
    assignmentDigest: base.assignmentDigest,
    expectedTrialGridDigest,
    gradeUnits,
    costCells,
  });
  if (!bound) return null;
  return {
    ...base,
    trialGridDigest: bound.trialGridDigest,
    gradesDigest: bound.gradesDigest,
    costsDigest: bound.costsDigest,
    units: bound.units,
  };
}

function validBootstrapSeed(seed: unknown): seed is Uint8Array {
  return seed instanceof Uint8Array && seed.byteLength >= 32 && seed.byteLength <= 1024;
}

/**
 * Paired, stratified PSU bootstrap for the registered uniform with-replacement-like design.
 * Both arms, replicates, grade bounds, and cost bounds remain together inside each resampled PSU.
 * Unequal-probability, material finite-population, and two-phase audit designs must use a separate
 * approved design-replicate estimator; they are not approximated by this function.
 */
function analyzePairedPsuBootstrapV1(inputValue: unknown, secretSeed: Uint8Array): EvaluationPairedBootstrapResult | null {
  const parsed = EvaluationPairedBootstrapInputV1.safeParse(inputValue);
  if (!parsed.success || !(secretSeed instanceof Uint8Array) || secretSeed.byteLength < 32 || secretSeed.byteLength > 1024) return null;
  const input: EvaluationPairedBootstrapInput = parsed.data;
  if (!gateEvidenceValid(input, "serviceAndHarmEvidence") || !gateEvidenceValid(input, "powerAndCoverageEvidence")
    || !gateEvidenceValid(input, "independentGradeEvidence")) return null;
  const prepared = prepare(input);
  if (!prepared) return null;

  const inputDigest = digestJson(input);
  const seedCommitment = hmacHex(secretSeed, SEED_DOMAIN, input.studyId, input.claimSlotId, inputDigest);
  const unsupportedDesigns: Array<EvaluationPairedBootstrapResult["reasonCodes"][number]> = [];
  if (input.samplingDesign !== "uniform_psu_with_replacement_like") unsupportedDesigns.push("SAMPLING_DESIGN_UNSUPPORTED");
  if (input.gradeSamplingDesign !== "full_frame_census") unsupportedDesigns.push("GRADE_DESIGN_UNSUPPORTED");
  if (prepared.samplingFractionFailed) unsupportedDesigns.push("FINITE_POPULATION_FRACTION_TOO_LARGE");
  if (unsupportedDesigns.length > 0) {
    return earlyInconclusive(input, prepared, inputDigest, seedCommitment, { deltaQuality: null, savings: null }, unsupportedDesigns);
  }

  const totalPsuSelections = prepared.strata.reduce((sum, stratum) => sum + stratum.psus.size, 0);
  const point = pointEstimate(prepared, input);
  const supportFailed = prepared.support.some((item) => item.independentPsuCount < item.minimumRequired);
  if (supportFailed) {
    const gateFailed = anyGateFailed(input);
    return sealResult(input, {
      inputDigest, seedCommitment, support: prepared.support,
      primary: emptySummary(), doubled: emptySummary(), pointEstimate: point,
      primaryDecision: gateFailed ? "FAIL" : "INCONCLUSIVE",
      doubledDecision: gateFailed ? "FAIL" : "INCONCLUSIVE",
      decision: gateFailed ? "FAIL" : "INCONCLUSIVE",
      decisionStability: "stable",
      reasonCodes: ["INSUFFICIENT_PSU_SUPPORT",
        ...(gateStatus(input, "serviceAndHarmEvidence") === "fail" ? ["SERVICE_OR_HARM_GATE_FAILED" as const] : []),
        ...(gateStatus(input, "serviceAndHarmEvidence") === "unresolved" ? ["SERVICE_OR_HARM_GATE_UNRESOLVED" as const] : []),
        ...(gateStatus(input, "powerAndCoverageEvidence") === "fail" ? ["POWER_OR_COVERAGE_FAILED" as const] : []),
        ...(gateStatus(input, "powerAndCoverageEvidence") === "unresolved" ? ["POWER_OR_COVERAGE_UNRESOLVED" as const] : []),
        ...(gateStatus(input, "independentGradeEvidence") === "fail" ? ["INDEPENDENT_GRADES_FAILED" as const] : []),
        ...(gateStatus(input, "independentGradeEvidence") === "unresolved" ? ["INDEPENDENT_GRADES_UNRESOLVED" as const] : [])],
    });
  }
  if (point.deltaQuality === null) {
    return earlyInconclusive(input, prepared, inputDigest, seedCommitment, point, ["ESTIMATOR_UNDEFINED"]);
  }
  if (totalPsuSelections * input.drawCount * 2 > MAX_SELECTION_WORK) {
    return earlyInconclusive(input, prepared, inputDigest, seedCommitment, point, ["COMPUTE_BUDGET_EXCEEDED"]);
  }

  const primaryDraws: Metrics[] = [];
  const doubledDraws: Metrics[] = [];
  let primaryFailed = 0;
  let doubledFailed = 0;
  for (let drawIndex = 0; drawIndex < input.drawCount * 2; drawIndex += 1) {
    const metrics = bootstrapDraw(prepared.strata, input, secretSeed, inputDigest, drawIndex);
    const primary = drawIndex < input.drawCount;
    if (!metrics || (input.savingsThreshold !== null && (metrics.savingsLower === null || metrics.savingsUpper === null))) {
      if (primary) primaryFailed += 1;
      doubledFailed += 1;
      continue;
    }
    if (primary) primaryDraws.push(metrics);
    doubledDraws.push(metrics);
  }

  const primarySummary = summarize(primaryDraws, primaryFailed, input.alphaClaim, input.savingsThreshold !== null);
  const doubledSummary = summarize(doubledDraws, doubledFailed, input.alphaClaim, input.savingsThreshold !== null);
  const primaryDecision = decide(primarySummary, input);
  const doubledDecision = decide(doubledSummary, input);
  const stable = primaryDecision === doubledDecision;
  const reasonCodes: Array<EvaluationPairedBootstrapResult["reasonCodes"][number]> = [];
  if (primaryFailed > 0 || doubledFailed > 0) {
    reasonCodes.push("FAILED_DRAWS");
    if (input.savingsThreshold !== null) reasonCodes.push("ZERO_COST_DENOMINATOR");
  }
  if (gateStatus(input, "serviceAndHarmEvidence") === "fail") reasonCodes.push("SERVICE_OR_HARM_GATE_FAILED");
  if (gateStatus(input, "serviceAndHarmEvidence") === "unresolved") reasonCodes.push("SERVICE_OR_HARM_GATE_UNRESOLVED");
  if (gateStatus(input, "powerAndCoverageEvidence") === "fail") reasonCodes.push("POWER_OR_COVERAGE_FAILED");
  if (gateStatus(input, "powerAndCoverageEvidence") === "unresolved") reasonCodes.push("POWER_OR_COVERAGE_UNRESOLVED");
  if (gateStatus(input, "independentGradeEvidence") === "fail") reasonCodes.push("INDEPENDENT_GRADES_FAILED");
  if (gateStatus(input, "independentGradeEvidence") === "unresolved") reasonCodes.push("INDEPENDENT_GRADES_UNRESOLVED");
  if ((primaryDecision === "INCONCLUSIVE" || doubledDecision === "INCONCLUSIVE") && primaryFailed === 0 && doubledFailed === 0) {
    reasonCodes.push("BOUNDARY_NOT_ESTABLISHED");
  }
  if (!stable) reasonCodes.push("DECISION_CHANGED_AT_DOUBLED_DRAWS");
  return sealResult(input, {
    inputDigest, seedCommitment, support: prepared.support,
    primary: primarySummary, doubled: doubledSummary, pointEstimate: point,
    primaryDecision, doubledDecision, decision: stable ? primaryDecision : "INCONCLUSIVE",
    decisionStability: stable ? "stable" : "unstable", reasonCodes: [...new Set(reasonCodes)],
  });
}

type PairedGateKey = "serviceAndHarmEvidence" | "powerAndCoverageEvidence" | "independentGradeEvidence";
function gateEvidenceValid(input: EvaluationPairedBootstrapInput, key: PairedGateKey): boolean {
  const evidence = input[key];
  return verifyRegisteredGuardrailsV1(evidence.registration, evidence.result);
}

function gateStatus(input: EvaluationPairedBootstrapInput, key: PairedGateKey): "pass" | "fail" | "unresolved" {
  const decision = input[key].result.decision;
  return decision === "PASS" ? "pass" : decision === "FAIL" ? "fail" : "unresolved";
}

function anyGateFailed(input: EvaluationPairedBootstrapInput): boolean {
  return (["serviceAndHarmEvidence", "powerAndCoverageEvidence", "independentGradeEvidence"] as const)
    .some((key) => gateStatus(input, key) === "fail");
}

function prepare(input: EvaluationPairedBootstrapInput): PreparedInput | null {
  const units = addSharedPoolServingCosts(input);
  if (!units) return null;
  const declaredStrata = new Map(input.strata.map((item) => [item.stratumId, item]));
  const taskRows = new Map<string, typeof input.units>();
  const unitIds = new Set<string>();
  for (const unit of units) {
    if (unitIds.has(unit.unitId)) return null;
    unitIds.add(unit.unitId);
    const armIds = unit.arms.map((arm) => arm.armId).sort();
    if (armIds[0] !== input.candidateArmId || armIds[1] !== input.controlArmId) return null;
    taskRows.set(unit.taskKey, [...(taskRows.get(unit.taskKey) ?? []), unit]);
  }

  const taskValues: TaskValue[] = [];
  const psuStrata = new Map<string, string>();
  const taskPsu = new Map<string, string>();
  for (const [taskKey, rows] of taskRows) {
    const first = rows[0]!;
    if (rows.some((row) => row.psuId !== first.psuId || row.stratumId !== first.stratumId || row.samplingWeight !== first.samplingWeight)) return null;
    const replicateOrdinals = rows.map((row) => row.replicateOrdinal).sort((a, b) => a - b);
    if (replicateOrdinals.some((ordinal, index) => ordinal !== index + 1)) return null;
    const previousStratum = psuStrata.get(first.psuId);
    if (previousStratum !== undefined && previousStratum !== first.stratumId) return null;
    psuStrata.set(first.psuId, first.stratumId);
    if (taskPsu.has(taskKey)) return null;
    taskPsu.set(taskKey, first.psuId);

    const value: TaskValue = {
      taskKey, psuId: first.psuId, stratumId: first.stratumId, samplingWeight: first.samplingWeight,
      qualityLower: { [input.candidateArmId]: 0, [input.controlArmId]: 0 },
      qualityUpper: { [input.candidateArmId]: 0, [input.controlArmId]: 0 },
      servingCostLower: { [input.candidateArmId]: 0, [input.controlArmId]: 0 },
      servingCostUpper: { [input.candidateArmId]: 0, [input.controlArmId]: 0 }, exactCost: true,
    };
    for (const row of rows) for (const arm of row.arms) {
      const lowerCost = BigInt(arm.servingCostLowerMicros);
      const upperCost = BigInt(arm.servingCostUpperMicros);
      if (lowerCost > MAX_SAFE_MICROS || upperCost > MAX_SAFE_MICROS) return null;
      value.qualityLower[arm.armId] = value.qualityLower[arm.armId]! + arm.qualityLower / rows.length;
      value.qualityUpper[arm.armId] = value.qualityUpper[arm.armId]! + arm.qualityUpper / rows.length;
      value.servingCostLower[arm.armId] = value.servingCostLower[arm.armId]! + Number(lowerCost) / rows.length;
      value.servingCostUpper[arm.armId] = value.servingCostUpper[arm.armId]! + Number(upperCost) / rows.length;
      value.exactCost = value.exactCost && lowerCost === upperCost;
    }
    taskValues.push(value);
  }

  const strata: PreparedStratum[] = [];
  const support: PreparedInput["support"] = [];
  let samplingFractionFailed = false;
  for (const plan of input.strata) {
    const tasks = taskValues.filter((task) => task.stratumId === plan.stratumId);
    const psus = new Map<string, TaskValue[]>();
    for (const task of tasks) psus.set(task.psuId, [...(psus.get(task.psuId) ?? []), task]);
    if (psus.size > plan.framePsuCount) return null;
    const samplingFraction = psus.size / plan.framePsuCount;
    if (samplingFraction > input.maximumSamplingFraction) samplingFractionFailed = true;
    support.push({ stratumId: plan.stratumId, framePsuCount: plan.framePsuCount, independentPsuCount: psus.size, samplingFraction, minimumRequired: plan.minimumIndependentPsuCount });
    strata.push({ ...plan, psus });
  }
  if (taskValues.some((task) => !declaredStrata.has(task.stratumId))) return null;
  return { strata, support, taskValues, samplingFractionFailed };
}

function pointEstimate(prepared: PreparedInput, input: EvaluationPairedBootstrapInput): EvaluationPairedBootstrapResult["pointEstimate"] {
  const metrics = measure(prepared.strata.map((stratum) => ({ stratum, selected: [...stratum.psus.keys()] })), input);
  if (!metrics) return { deltaQuality: null, savings: null };
  const exactGrades = prepared.taskValues.every((task) =>
    task.qualityLower[input.candidateArmId] === task.qualityUpper[input.candidateArmId]
    && task.qualityLower[input.controlArmId] === task.qualityUpper[input.controlArmId]);
  const exactCosts = prepared.taskValues.every((task) => task.exactCost);
  return {
    deltaQuality: exactGrades ? metrics.deltaQualityPrimary : null,
    savings: exactCosts ? metrics.savingsLower : null,
  };
}

function addSharedPoolServingCosts(input: EvaluationPairedBootstrapInput): EvaluationPairedBootstrapInput["units"] | null {
  if (!input.sharedPoolAllocations?.length && input.registeredPools.length === 0) return input.units;
  const units = input.units.map((unit) => ({ ...unit, arms: unit.arms.map((arm) => ({ ...arm })) }));
  const unitsById = new Map(units.map((unit) => [unit.unitId, unit]));
  if (unitsById.size !== units.length) return null;
  const poolIdentities = new Set<string>();
  const registrations = new Map(input.registeredPools.map((pool) => [
    [pool.poolId, pool.payerRef, pool.resourceRef, pool.periodStartUtc, pool.periodEndUtc, pool.ledger].join("\u0000"), pool,
  ]));
  if (registrations.size !== input.registeredPools.length
    || registrations.size !== (input.sharedPoolAllocations?.length ?? 0)) return null;
  for (const allocation of input.sharedPoolAllocations ?? []) {
    const { digest, ...body } = allocation;
    const identity = [allocation.poolId, allocation.payerRef, allocation.resourceRef, allocation.periodStartUtc,
      allocation.periodEndUtc, allocation.ledger].join("\u0000");
    const registration = registrations.get(identity);
    if (digestJson(body) !== digest || allocation.studyId !== input.studyId
      || allocation.assignmentDigest !== input.assignmentDigest
      || digestEvaluationTrialGridV1(allocation.rows.map((row) => row.trial)) !== allocation.eligibleTrialGridDigest
      || !registration || registration.totalUsdMicros !== allocation.totalUsdMicros
      || registration.eligibleTrialGridDigest !== allocation.eligibleTrialGridDigest
      || registration.scopeDigest !== allocation.scopeDigest || registration.driverRevision !== allocation.driverRevision
      || registration.sourceEvidenceDigest !== allocation.sourceEvidenceDigest
      || registration.assignmentDigest !== allocation.assignmentDigest) return null;
    if (poolIdentities.has(identity)) return null;
    poolIdentities.add(identity);
    if (allocation.ledger !== "serving") continue;
    for (const row of allocation.rows) {
      if (row.trial.arm !== input.candidateArmId && row.trial.arm !== input.controlArmId) continue;
      const unit = unitsById.get(row.unitId);
      const arm = unit?.arms.find((item) => item.armId === row.trial.arm);
      if (!unit || !arm) return null;
      const lower = (BigInt(arm.servingCostLowerMicros) + BigInt(row.allocatedUsdMicros)).toString();
      const upper = (BigInt(arm.servingCostUpperMicros) + BigInt(row.allocatedUsdMicros)).toString();
      if (lower.length > 40 || upper.length > 40) return null;
      arm.servingCostLowerMicros = lower;
      arm.servingCostUpperMicros = upper;
    }
  }
  return units;
}

function bootstrapDraw(
  strata: PreparedStratum[], input: EvaluationPairedBootstrapInput, seed: Uint8Array, inputDigest: string, drawIndex: number,
): Metrics | null {
  const selections: Array<{ stratum: PreparedStratum; selected: string[] }> = [];
  for (const stratum of strata) {
    const psuIds = [...stratum.psus.keys()].sort();
    const random = new HmacIndexStream(seed, [STREAM_DOMAIN, input.studyId, input.claimSlotId, inputDigest, stratum.stratumId, String(drawIndex)]);
    const selected = Array.from({ length: psuIds.length }, () => psuIds[random.below(psuIds.length)]!);
    selections.push({ stratum, selected });
  }
  return measure(selections, input);
}

function measure(selections: Array<{ stratum: PreparedStratum; selected: string[] }>, input: EvaluationPairedBootstrapInput): Metrics | null {
  const aggregate = {
    candidateQualityLower: 0, candidateQualityUpper: 0, controlQualityLower: 0, controlQualityUpper: 0,
    candidateCostLower: 0, candidateCostUpper: 0, controlCostLower: 0, controlCostUpper: 0,
    candidateCostPrimary: 0, controlCostPrimary: 0,
  };
  let exactCost = true;
  for (const { stratum, selected } of selections) {
    const sums = {
      candidateQualityLower: 0, candidateQualityUpper: 0, controlQualityLower: 0, controlQualityUpper: 0,
      candidateCostLower: 0, candidateCostUpper: 0, controlCostLower: 0, controlCostUpper: 0,
      candidateCostPrimary: 0, controlCostPrimary: 0, totalWeight: 0,
    };
    for (const psuId of selected) for (const task of stratum.psus.get(psuId) ?? []) {
      const weight = task.samplingWeight;
      sums.totalWeight += weight;
      sums.candidateQualityLower += weight * task.qualityLower[input.candidateArmId]!;
      sums.candidateQualityUpper += weight * task.qualityUpper[input.candidateArmId]!;
      sums.controlQualityLower += weight * task.qualityLower[input.controlArmId]!;
      sums.controlQualityUpper += weight * task.qualityUpper[input.controlArmId]!;
      sums.candidateCostLower += weight * task.servingCostLower[input.candidateArmId]!;
      sums.candidateCostUpper += weight * task.servingCostUpper[input.candidateArmId]!;
      sums.controlCostLower += weight * task.servingCostLower[input.controlArmId]!;
      sums.controlCostUpper += weight * task.servingCostUpper[input.controlArmId]!;
      sums.candidateCostPrimary += weight * (task.servingCostLower[input.candidateArmId]! / 2 + task.servingCostUpper[input.candidateArmId]! / 2);
      sums.controlCostPrimary += weight * (task.servingCostLower[input.controlArmId]! / 2 + task.servingCostUpper[input.controlArmId]! / 2);
      exactCost = exactCost && task.exactCost;
    }
    if (!(sums.totalWeight > 0) || !Number.isFinite(sums.totalWeight)) return null;
    aggregate.candidateQualityLower += stratum.targetShare * sums.candidateQualityLower / sums.totalWeight;
    aggregate.candidateQualityUpper += stratum.targetShare * sums.candidateQualityUpper / sums.totalWeight;
    aggregate.controlQualityLower += stratum.targetShare * sums.controlQualityLower / sums.totalWeight;
    aggregate.controlQualityUpper += stratum.targetShare * sums.controlQualityUpper / sums.totalWeight;
    aggregate.candidateCostLower += stratum.targetShare * sums.candidateCostLower / sums.totalWeight;
    aggregate.candidateCostUpper += stratum.targetShare * sums.candidateCostUpper / sums.totalWeight;
    aggregate.controlCostLower += stratum.targetShare * sums.controlCostLower / sums.totalWeight;
    aggregate.controlCostUpper += stratum.targetShare * sums.controlCostUpper / sums.totalWeight;
    aggregate.candidateCostPrimary += stratum.targetShare * sums.candidateCostPrimary / sums.totalWeight;
    aggregate.controlCostPrimary += stratum.targetShare * sums.controlCostPrimary / sums.totalWeight;
  }
  if (Object.values(aggregate).some((value) => !Number.isFinite(value))) return null;
  const savingsLower = aggregate.controlCostLower > 0 ? 1 - aggregate.candidateCostUpper / aggregate.controlCostLower : null;
  const savingsUpper = aggregate.controlCostUpper > 0 ? 1 - aggregate.candidateCostLower / aggregate.controlCostUpper : null;
  const savingsPrimary = exactCost && aggregate.controlCostPrimary > 0
    ? 1 - aggregate.candidateCostPrimary / aggregate.controlCostPrimary : null;
  return {
    deltaQualityLower: aggregate.candidateQualityLower - aggregate.controlQualityUpper,
    deltaQualityUpper: aggregate.candidateQualityUpper - aggregate.controlQualityLower,
    deltaQualityPrimary: aggregate.candidateQualityLower - aggregate.controlQualityLower,
    savingsLower, savingsUpper, savingsPrimary,
  };
}

function summarize(draws: Metrics[], failedDraws: number, alpha: number, requireSavings: boolean): DrawSummary {
  if (failedDraws > 0 || draws.length === 0) {
    return { validDraws: draws.length, failedDraws, deltaQuality: null, savings: null };
  }
  const deltaLower = quantile(draws.map((item) => item.deltaQualityLower), alpha);
  const deltaUpper = quantile(draws.map((item) => item.deltaQualityUpper), 1 - alpha);
  const savingsLower = requireSavings ? quantile(draws.map((item) => item.savingsLower!), alpha) : null;
  const savingsUpper = requireSavings ? quantile(draws.map((item) => item.savingsUpper!), 1 - alpha) : null;
  return {
    validDraws: draws.length,
    failedDraws,
    deltaQuality: { lower: deltaLower, upper: deltaUpper },
    savings: requireSavings ? { lower: savingsLower!, upper: savingsUpper! } : null,
  };
}

function quantile(values: number[], probability: number): number {
  const ordered = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(ordered.length - 1, Math.ceil(probability * ordered.length) - 1));
  return ordered[index]!;
}

function decide(summary: DrawSummary, input: EvaluationPairedBootstrapInput): "PASS" | "FAIL" | "INCONCLUSIVE" {
  if (anyGateFailed(input)) return "FAIL";
  if (gateStatus(input, "serviceAndHarmEvidence") === "unresolved"
    || gateStatus(input, "powerAndCoverageEvidence") === "unresolved"
    || gateStatus(input, "independentGradeEvidence") === "unresolved"
    || summary.failedDraws > 0 || summary.deltaQuality === null) return "INCONCLUSIVE";
  if (input.savingsThreshold !== null && summary.savings === null) return "INCONCLUSIVE";
  const qualityPass = summary.deltaQuality.lower > input.qualityThreshold;
  const savingsPass = input.savingsThreshold === null || summary.savings!.lower > input.savingsThreshold;
  if (qualityPass && savingsPass && summary.validDraws > 0) return "PASS";
  const qualityFail = summary.deltaQuality.upper <= input.qualityThreshold;
  const savingsFail = input.savingsThreshold !== null && summary.savings!.upper <= input.savingsThreshold;
  return qualityFail || savingsFail ? "FAIL" : "INCONCLUSIVE";
}

function emptySummary(): DrawSummary { return { validDraws: 0, failedDraws: 0, deltaQuality: null, savings: null }; }

function earlyInconclusive(
  input: EvaluationPairedBootstrapInput,
  prepared: PreparedInput,
  inputDigest: string,
  seedCommitment: string,
  point: EvaluationPairedBootstrapResult["pointEstimate"],
  reasonCodes: EvaluationPairedBootstrapResult["reasonCodes"],
): EvaluationPairedBootstrapResult | null {
  const guardrailFailure = anyGateFailed(input);
  return sealResult(input, {
    inputDigest, seedCommitment, support: prepared.support,
    primary: emptySummary(), doubled: emptySummary(), pointEstimate: point,
    primaryDecision: guardrailFailure ? "FAIL" : "INCONCLUSIVE",
    doubledDecision: guardrailFailure ? "FAIL" : "INCONCLUSIVE",
    decision: guardrailFailure ? "FAIL" : "INCONCLUSIVE",
    decisionStability: "stable",
    reasonCodes: [
      ...reasonCodes,
      ...(gateStatus(input, "serviceAndHarmEvidence") === "fail" ? ["SERVICE_OR_HARM_GATE_FAILED" as const] : []),
      ...(gateStatus(input, "serviceAndHarmEvidence") === "unresolved" ? ["SERVICE_OR_HARM_GATE_UNRESOLVED" as const] : []),
      ...(gateStatus(input, "powerAndCoverageEvidence") === "fail" ? ["POWER_OR_COVERAGE_FAILED" as const] : []),
      ...(gateStatus(input, "powerAndCoverageEvidence") === "unresolved" ? ["POWER_OR_COVERAGE_UNRESOLVED" as const] : []),
      ...(gateStatus(input, "independentGradeEvidence") === "fail" ? ["INDEPENDENT_GRADES_FAILED" as const] : []),
      ...(gateStatus(input, "independentGradeEvidence") === "unresolved" ? ["INDEPENDENT_GRADES_UNRESOLVED" as const] : []),
    ],
  });
}

function sealResult(input: EvaluationPairedBootstrapInput, values: {
  inputDigest: string; seedCommitment: string; support: PreparedInput["support"];
  primary: DrawSummary; doubled: DrawSummary; pointEstimate: EvaluationPairedBootstrapResult["pointEstimate"];
  primaryDecision: "PASS" | "FAIL" | "INCONCLUSIVE"; doubledDecision: "PASS" | "FAIL" | "INCONCLUSIVE";
  decision: "PASS" | "FAIL" | "INCONCLUSIVE"; decisionStability: "stable" | "unstable";
  reasonCodes: EvaluationPairedBootstrapResult["reasonCodes"];
}): EvaluationPairedBootstrapResult | null {
  const body = {
    schemaVersion: 1 as const,
    method: "stratified_paired_psu_bootstrap_v1" as const,
    rngRevision: "hmac_sha256_rejection_v1" as const,
    quantileMethod: "inverse_empirical_cdf_v1" as const,
    studyId: input.studyId,
    claimSlotId: input.claimSlotId,
    assignmentDigest: input.assignmentDigest,
    trialGridDigest: input.trialGridDigest,
    gradesDigest: input.gradesDigest,
    costsDigest: input.costsDigest,
    manifestDigest: input.manifestDigest,
    samplingDesign: input.samplingDesign,
    gradeSamplingDesign: input.gradeSamplingDesign,
    maximumSamplingFraction: input.maximumSamplingFraction,
    inputDigest: values.inputDigest,
    sharedPoolEvidenceDigest: digestJson({
      registrations: input.registeredPools.map((item) => digestJson(item)).sort(),
      allocations: (input.sharedPoolAllocations ?? []).map((item) => item.digest).sort(),
    }),
    sharedPoolCount: input.registeredPools.length,
    seedCommitment: values.seedCommitment,
    candidateArmId: input.candidateArmId,
    controlArmId: input.controlArmId,
    alphaClaim: input.alphaClaim,
    familyClaimCount: input.familyClaimCount,
    drawCount: input.drawCount,
    qualityThreshold: input.qualityThreshold,
    savingsThreshold: input.savingsThreshold,
    primary: values.primary,
    doubled: values.doubled,
    pointEstimate: values.pointEstimate,
    support: values.support,
    serviceAndHarmGate: gateStatus(input, "serviceAndHarmEvidence"),
    serviceAndHarmEvidenceDigest: input.serviceAndHarmEvidence.result.digest,
    powerAndCoverageGate: gateStatus(input, "powerAndCoverageEvidence"),
    powerAndCoverageEvidenceDigest: input.powerAndCoverageEvidence.result.digest,
    independentGradeGate: gateStatus(input, "independentGradeEvidence"),
    independentGradeEvidenceDigest: input.independentGradeEvidence.result.digest,
    primaryDecision: values.primaryDecision,
    doubledDecision: values.doubledDecision,
    decision: values.decision,
    decisionStability: values.decisionStability,
    reasonCodes: values.reasonCodes,
  };
  const result = { ...body, digest: digestJson(body) };
  return EvaluationPairedBootstrapResultV1.safeParse(result).success ? result : null;
}

class HmacIndexStream {
  private block = Buffer.alloc(0);
  private offset = 32;
  private counter = 0;
  private readonly key: Buffer;

  constructor(seed: Uint8Array, context: string[]) {
    const mac = createHmac("sha256", seed);
    for (const value of context) {
      const bytes = Buffer.from(value, "utf8");
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(bytes.byteLength);
      mac.update(length).update(bytes);
    }
    this.key = mac.digest();
  }

  below(bound: number): number {
    if (!Number.isSafeInteger(bound) || bound < 1 || bound > 0xffff_ffff) throw new RangeError("BOOTSTRAP_BOUND_INVALID");
    const range = 0x1_0000_0000;
    const limit = Math.floor(range / bound) * bound;
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const value = this.nextUint32();
      if (value < limit) return value % bound;
    }
    throw new Error("BOOTSTRAP_RNG_REJECTION_LIMIT");
  }

  private nextUint32(): number {
    if (this.offset > 28) {
      const counter = Buffer.allocUnsafe(4);
      counter.writeUInt32BE(this.counter);
      this.counter += 1;
      this.block = createHmac("sha256", this.key).update(counter).digest();
      this.offset = 0;
    }
    const value = this.block.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }
}

function hmacHex(seed: Uint8Array, ...parts: string[]): string {
  const mac = createHmac("sha256", seed);
  for (const value of parts) {
    const bytes = Buffer.from(value, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.byteLength);
    mac.update(length).update(bytes);
  }
  return mac.digest("hex");
}
