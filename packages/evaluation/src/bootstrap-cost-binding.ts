import { digestJson, canonicalJson } from "@noitra/admission";
import {
  EvaluationCostCellResultV1,
  EvaluationPairedBootstrapUnitV1,
  EvaluationTrialKeyV1,
} from "@noitra/contracts/v1";
import { z } from "zod";
import { digestEvaluationTrialGridV1 } from "./costs.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
type BootstrapUnit = z.infer<typeof EvaluationPairedBootstrapUnitV1>;
const GradeArmV1 = z.strictObject({
  trial: EvaluationTrialKeyV1,
  qualityLower: z.number().finite().min(0).max(1),
  qualityUpper: z.number().finite().min(0).max(1),
  gradeStatus: z.enum(["scored", "unresolved"]),
}).superRefine((value, ctx) => {
  if (value.qualityLower > value.qualityUpper) {
    ctx.addIssue({ code: "custom", path: ["qualityUpper"], message: "Grade bounds must be ordered." });
  }
  if (value.gradeStatus === "scored" && value.qualityLower !== value.qualityUpper) {
    ctx.addIssue({ code: "custom", path: ["qualityLower"], message: "Scored grades must be exact." });
  }
  if (value.gradeStatus === "unresolved" && (value.qualityLower !== 0 || value.qualityUpper !== 1)) {
    ctx.addIssue({ code: "custom", path: ["qualityLower"], message: "Unresolved grades must retain the full adverse interval." });
  }
});

const GradeUnitV1 = z.strictObject({
  unitId: z.uuid(),
  taskKey: Digest,
  replicateOrdinal: z.number().int().min(1).max(1_000_000),
  psuId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  stratumId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  samplingWeight: z.number().finite().gt(0).max(1_000_000),
  arms: z.array(GradeArmV1).length(2),
}).superRefine((unit, ctx) => {
  const [left, right] = unit.arms;
  if (!left || !right) return;
  if (left.trial.arm === right.trial.arm) {
    ctx.addIssue({ code: "custom", path: ["arms"], message: "A matched assignment must contain two distinct arms." });
  }
  const block = (trial: typeof left.trial) => canonicalJson({
    tenantId: trial.tenantId,
    studyId: trial.studyId,
    taskRevision: trial.taskRevision,
    replicate: trial.replicate,
    scenario: trial.scenario,
  });
  if (block(left.trial) !== block(right.trial)) {
    ctx.addIssue({ code: "custom", path: ["arms"], message: "Matched arms must share the exact task, replicate, and scenario." });
  }
});

export const EvaluationBootstrapCostBindingInputSchemaV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assignmentDigest: Digest,
  expectedTrialGridDigest: Digest,
  gradeUnits: z.array(GradeUnitV1).min(2).max(100_000),
  costCells: z.array(EvaluationCostCellResultV1).min(2).max(100_000),
});
const EvaluationBootstrapCostBindingResultSchemaV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assignmentDigest: Digest,
  trialGridDigest: Digest,
  gradesDigest: Digest,
  costsDigest: Digest,
  units: z.array(EvaluationPairedBootstrapUnitV1).min(2).max(100_000),
  bindingDigest: Digest,
});

export type EvaluationBootstrapCostBindingInputV1 = z.input<typeof EvaluationBootstrapCostBindingInputSchemaV1>;
export type EvaluationBootstrapCostBindingResultV1 = z.infer<typeof EvaluationBootstrapCostBindingResultSchemaV1>;

/**
 * Bind reconciled per-trial serving-cost cells to the exact grade and assignment rows used by
 * the paired bootstrap. This proves structural completeness and digest linkage only; it does
 * not authenticate the assignment, grades, source inventory, tariffs, or accounting snapshot.
 */
export function bindEvaluationCostsToBootstrapUnitsV1(inputValue: unknown): EvaluationBootstrapCostBindingResultV1 | null {
  const parsed = EvaluationBootstrapCostBindingInputSchemaV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const input = parsed.data;
  const gradeByTrial = new Map<string, { unit: (typeof input.gradeUnits)[number]; arm: (typeof input.gradeUnits)[number]["arms"][number] }>();
  const unitIds = new Set<string>();
  const trials = input.gradeUnits.flatMap((unit) => unit.arms.map((arm) => arm.trial));
  for (const unit of input.gradeUnits) {
    if (unitIds.has(unit.unitId)) return null;
    unitIds.add(unit.unitId);
    for (const arm of unit.arms) {
      const key = canonicalJson(arm.trial);
      if (gradeByTrial.has(key)) return null;
      gradeByTrial.set(key, { unit, arm });
    }
  }
  const trialGridDigest = digestEvaluationTrialGridV1(trials);
  if (trialGridDigest === null || trialGridDigest !== input.expectedTrialGridDigest) return null;

  const costByTrial = new Map<string, (typeof input.costCells)[number]>();
  for (const cell of input.costCells) {
    const key = canonicalJson(cell.trial);
    if (!gradeByTrial.has(key) || costByTrial.has(key)) return null;
    costByTrial.set(key, cell);
  }
  if (costByTrial.size !== gradeByTrial.size) return null;

  const grouped = new Map<string, BootstrapUnit>();
  const costEvidence: Array<{ trial: unknown; evidenceDigest: string; status: string; servingLowerMicros: string; servingUpperMicros: string }> = [];
  const gradeEvidence: Array<{ unitId: string; taskKey: string; replicateOrdinal: number; psuId: string; stratumId: string; samplingWeight: number; arms: unknown[] }> = [];

  for (const unit of input.gradeUnits) {
    const observations = unit.arms.map((gradeArm) => {
      const cell = costByTrial.get(canonicalJson(gradeArm.trial));
      if (!cell) return null;
      costEvidence.push({ trial: cell.trial, evidenceDigest: cell.evidenceDigest, status: cell.status,
        servingLowerMicros: cell.servingLowerMicros, servingUpperMicros: cell.servingUpperMicros });
      return {
        armId: gradeArm.trial.arm,
        qualityLower: gradeArm.qualityLower,
        qualityUpper: gradeArm.qualityUpper,
        gradeStatus: gradeArm.gradeStatus,
        servingCostLowerMicros: cell.servingLowerMicros,
        servingCostUpperMicros: cell.servingUpperMicros,
      };
    });
    if (observations.some((item) => item === null)) return null;
    const arms = observations.sort((left, right) => left!.armId < right!.armId ? -1 : left!.armId > right!.armId ? 1 : 0);
    const observation = {
      unitId: unit.unitId,
      taskKey: unit.taskKey,
      replicateOrdinal: unit.replicateOrdinal,
      psuId: unit.psuId,
      stratumId: unit.stratumId,
      samplingWeight: unit.samplingWeight,
      arms,
    };
    gradeEvidence.push({ ...unit, arms: unit.arms.map((arm) => ({ ...arm })).sort((left, right) =>
      left.trial.arm < right.trial.arm ? -1 : left.trial.arm > right.trial.arm ? 1 : 0) });
    if (!EvaluationPairedBootstrapUnitV1.safeParse(observation).success) return null;
    grouped.set(unit.unitId, observation as BootstrapUnit);
  }

  const units = [...grouped.values()].sort((left, right) => left.unitId < right.unitId ? -1 : left.unitId > right.unitId ? 1 : 0);
  costEvidence.sort((left, right) => canonicalJson(left.trial) < canonicalJson(right.trial) ? -1
    : canonicalJson(left.trial) > canonicalJson(right.trial) ? 1 : 0);
  gradeEvidence.sort((left, right) => left.unitId < right.unitId ? -1 : left.unitId > right.unitId ? 1 : 0);
  const body = {
    schemaVersion: 1 as const,
    assignmentDigest: input.assignmentDigest,
    trialGridDigest,
    gradesDigest: digestJson({ schemaVersion: 1, assignmentDigest: input.assignmentDigest, gradeUnits: gradeEvidence }),
    costsDigest: digestJson({ schemaVersion: 1, assignmentDigest: input.assignmentDigest, trialGridDigest, costCells: costEvidence }),
    units,
  };
  const result = { ...body, bindingDigest: digestJson(body) };
  return EvaluationBootstrapCostBindingResultSchemaV1.safeParse(result).success ? result : null;
}

/** Rebuild the exact cost/grade binding and verify its canonical digest for independent replay. */
export function verifyEvaluationCostBootstrapBindingV1(inputValue: unknown, resultValue: unknown): boolean {
  const stored = EvaluationBootstrapCostBindingResultSchemaV1.safeParse(resultValue);
  if (!stored.success) return false;
  const { bindingDigest, ...body } = stored.data;
  if (digestJson(body) !== bindingDigest) return false;
  const replayed = bindEvaluationCostsToBootstrapUnitsV1(inputValue);
  return replayed !== null && digestJson(replayed) === digestJson(stored.data);
}
