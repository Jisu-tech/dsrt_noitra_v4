import { z } from "zod";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);

/** A preregistered, matched unit. It contains revision identifiers, never task content. */
export const EvaluationAssignmentUnitV1 = z.strictObject({
  unitId: z.uuid(),
  stratumId: Id,
  taskRevisionId: Id,
  replicateOrdinal: z.number().int().min(1).max(1_000_000),
  scenarioRevisionId: Id,
});

export const EvaluationAssignmentInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  studyId: z.uuid(),
  armIds: z.array(Id).min(2).max(12),
  units: z.array(EvaluationAssignmentUnitV1).min(2).max(100_000),
});

export const EvaluationUnitAssignmentV1 = z.strictObject({
  unitId: z.uuid(),
  stratumId: Id,
  sequenceOrdinal: z.number().int().min(0).max(1_000_000),
  startOrder: z.number().int().min(1).max(100_000),
  armOrder: z.array(Id).min(2).max(12),
});

export const EvaluationAssignmentMaterializationV1 = z.strictObject({
  schemaVersion: z.literal(1),
  studyId: z.uuid(),
  assignmentMethod: z.literal("balanced_latin_square_v1"),
  inputDigest: Digest,
  seedCommitment: Digest,
  assignments: z.array(EvaluationUnitAssignmentV1).min(2).max(100_000),
  digest: Digest,
});

export const EvaluationTrialKeyV1 = z.strictObject({
  tenantId: z.uuid(),
  studyId: z.uuid(),
  taskRevision: Digest,
  replicate: z.number().int().min(0).max(1_000_000),
  scenario: Id,
  arm: Id,
});
const TrialKeyV1 = EvaluationTrialKeyV1;

export const EvaluationTrialGridV1 = z.array(EvaluationTrialKeyV1).min(1).max(100_000);

const CanonicalDecimal = z.string().max(128)
  .regex(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/)
  .refine((value) => value !== "-0", "Negative zero is not canonical.");
const SignedMicros = z.string().regex(/^(?:0|[1-9][0-9]*|-[1-9][0-9]*)$/).max(40);
const NonnegativeMicros = z.string().regex(/^(?:0|[1-9][0-9]*)$/).max(40);
const SourceKey = z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));

function orderedCostBounds(known: string, lower: string, upper: string): boolean {
  try {
    const knownValue = BigInt(known);
    const lowerValue = BigInt(lower);
    return lowerValue >= knownValue && BigInt(upper) >= lowerValue;
  } catch { return false; }
}

function exactCostBounds(known: string, lower: string, upper: string): boolean {
  try { return BigInt(known) === BigInt(lower) && BigInt(known) === BigInt(upper); }
  catch { return false; }
}

/** One billed component in the N4-16 immutable cost-posting interchange format. */
export const EvaluationCostPostingV1 = z.strictObject({
  trial: TrialKeyV1,
  sourceKey: SourceKey,
  attemptId: z.uuid().nullable(),
  rate: Digest,
  sku: z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
  nativeQuantity: CanonicalDecimal,
  usdMicros: SignedMicros,
  ledger: z.enum(["serving", "qualification"]),
  adjustsSourceKey: SourceKey.nullable(),
}).superRefine((posting, ctx) => {
  if (posting.adjustsSourceKey === null && (posting.nativeQuantity.startsWith("-") || posting.nativeQuantity === "0")) {
    ctx.addIssue({ code: "custom", path: ["nativeQuantity"], message: "Original billed quantities must be greater than zero; signed or zero quantities belong to an explicit adjustment." });
  }
});

export const EvaluationCostSuspenseV1 = z.strictObject({
  sourceKey: SourceKey,
  attemptId: z.uuid().nullable(),
  ledger: z.enum(["serving", "qualification"]),
  lowerMicros: NonnegativeMicros,
  upperMicros: NonnegativeMicros,
}).refine((value) => {
  try { return BigInt(value.lowerMicros) <= BigInt(value.upperMicros); }
  catch { return false; }
}, {
  path: ["upperMicros"], message: "Suspense upper exposure must be at least its lower exposure.",
});

/** Evidence-backed per-assignment receipt state; unresolved spend remains an explicit bound. */
export const EvaluationCostCellReceiptV1 = z.strictObject({
  trial: TrialKeyV1,
  status: z.enum(["reconciled", "bounded_suspense"]),
  evidenceDigest: Digest,
  /** Complete source inventory from the authorized cost-evidence snapshot. */
  expectedSourceKeys: z.array(SourceKey).min(1).max(100_000),
  suspense: z.array(EvaluationCostSuspenseV1).max(256),
}).superRefine((receipt, ctx) => {
  if ((receipt.status === "reconciled") !== (receipt.suspense.length === 0)) {
    ctx.addIssue({ code: "custom", path: ["suspense"], message: "Reconciled receipts require no suspense; bounded suspense receipts require at least one unresolved source." });
  }
  const keys = new Set<string>();
  for (const [index, sourceKey] of receipt.expectedSourceKeys.entries()) {
    if (keys.has(sourceKey)) ctx.addIssue({ code: "custom", path: ["expectedSourceKeys", index], message: "Expected source keys must be unique." });
    keys.add(sourceKey);
  }
  if (receipt.expectedSourceKeys.some((sourceKey, index) => index > 0 && receipt.expectedSourceKeys[index - 1]! >= sourceKey)) {
    ctx.addIssue({ code: "custom", path: ["expectedSourceKeys"], message: "Expected source keys must use stable lexical ordering." });
  }
  const suspenseKeys = new Set<string>();
  for (const [index, item] of receipt.suspense.entries()) {
    if (suspenseKeys.has(item.sourceKey)) ctx.addIssue({ code: "custom", path: ["suspense", index, "sourceKey"], message: "Suspense source keys must be unique within a trial." });
    suspenseKeys.add(item.sourceKey);
    if (!keys.has(item.sourceKey)) ctx.addIssue({ code: "custom", path: ["suspense", index, "sourceKey"], message: "Suspense source must be listed in the complete expected-source inventory." });
  }
});

export const EvaluationCostCellInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  trial: TrialKeyV1,
  postings: z.array(EvaluationCostPostingV1).max(100_000),
  receipt: EvaluationCostCellReceiptV1,
});

export const EvaluationCostCellResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  trial: TrialKeyV1,
  evidenceDigest: Digest,
  servingKnownMicros: NonnegativeMicros,
  servingLowerMicros: NonnegativeMicros,
  servingUpperMicros: NonnegativeMicros,
  qualificationLowerMicros: NonnegativeMicros,
  qualificationUpperMicros: NonnegativeMicros,
  qualificationMicros: NonnegativeMicros,
  status: z.enum(["reconciled", "bounded_suspense"]),
  sourcePostingCount: z.number().int().min(0).max(100_000),
  suspenseSourceCount: z.number().int().min(0).max(256),
}).superRefine((result, ctx) => {
  if (!orderedCostBounds(result.servingKnownMicros, result.servingLowerMicros, result.servingUpperMicros)
    || !orderedCostBounds(result.qualificationMicros, result.qualificationLowerMicros, result.qualificationUpperMicros)) {
    ctx.addIssue({ code: "custom", path: ["servingUpperMicros"], message: "Cost bounds must contain known amounts and be ordered." });
  }
  if ((result.status === "reconciled") !== (result.suspenseSourceCount === 0)
    || (result.status === "reconciled" && (!exactCostBounds(result.servingKnownMicros, result.servingLowerMicros, result.servingUpperMicros)
      || !exactCostBounds(result.qualificationMicros, result.qualificationLowerMicros, result.qualificationUpperMicros)))) {
    ctx.addIssue({ code: "custom", path: ["status"], message: "Reconciled cost cells require zero suspense and exact known amounts." });
  }
});

export const EvaluationCostStudyInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  armIds: z.array(Id).min(2).max(12),
  frozenAssignmentDigest: Digest,
  frozenTrialGridDigest: Digest,
  assignedTrials: z.array(TrialKeyV1).min(2).max(100_000),
  costCells: z.array(EvaluationCostCellResultV1).min(2).max(100_000),
});

export const EvaluationCostArmTotalV1 = z.strictObject({
  armId: Id,
  assignedTrialCount: z.number().int().min(1).max(100_000),
  servingKnownMicros: NonnegativeMicros,
  servingLowerMicros: NonnegativeMicros,
  servingUpperMicros: NonnegativeMicros,
  qualificationKnownMicros: NonnegativeMicros,
  qualificationLowerMicros: NonnegativeMicros,
  qualificationUpperMicros: NonnegativeMicros,
}).superRefine((total, ctx) => {
  if (!orderedCostBounds(total.servingKnownMicros, total.servingLowerMicros, total.servingUpperMicros)
    || !orderedCostBounds(total.qualificationKnownMicros, total.qualificationLowerMicros, total.qualificationUpperMicros)) {
    ctx.addIssue({ code: "custom", path: ["servingUpperMicros"], message: "Aggregated cost bounds must contain known amounts and be ordered." });
  }
});

export const EvaluationCostStudyResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  tenantId: z.uuid(),
  studyId: z.uuid(),
  assignmentDigest: Digest,
  trialGridDigest: Digest,
  evidenceDigest: Digest,
  armTotals: z.array(EvaluationCostArmTotalV1).min(2).max(12),
  pairedBlockCount: z.number().int().min(1).max(50_000),
  interpretation: z.literal("descriptive_unweighted_totals_only"),
}).superRefine((result, ctx) => {
  const armIds = result.armTotals.map((arm) => arm.armId);
  if (new Set(armIds).size !== armIds.length || armIds.some((arm, index) => index > 0 && armIds[index - 1]! >= arm)) {
    ctx.addIssue({ code: "custom", path: ["armTotals"], message: "Arm totals must use unique stable arm ordering." });
  }
  if (result.armTotals.some((arm) => arm.assignedTrialCount !== result.pairedBlockCount)) {
    ctx.addIssue({ code: "custom", path: ["armTotals"], message: "Each arm must include exactly one assigned cell per paired block." });
  }
});

const DriverUnits = z.string().regex(/^(0|[1-9][0-9]{0,39})$/);

function trialBlockKey(trial: z.infer<typeof TrialKeyV1>): string {
  return [trial.tenantId, trial.studyId, trial.taskRevision, String(trial.replicate).padStart(7, "0"), trial.scenario].join("\u0000");
}

function validTrialUnitAssignments(rows: Array<{ trial: z.infer<typeof TrialKeyV1>; unitId: string }>): boolean {
  const unitByBlock = new Map<string, string>();
  const blockByUnit = new Map<string, string>();
  const blockArm = new Set<string>();
  for (const row of rows) {
    const block = trialBlockKey(row.trial);
    const priorUnit = unitByBlock.get(block);
    const priorBlock = blockByUnit.get(row.unitId);
    if (priorUnit !== undefined && priorUnit !== row.unitId || priorBlock !== undefined && priorBlock !== block
      || blockArm.has(`${block}\u0000${row.trial.arm}`)) return false;
    unitByBlock.set(block, row.unitId);
    blockByUnit.set(row.unitId, block);
    blockArm.add(`${block}\u0000${row.trial.arm}`);
  }
  return true;
}

/** A sealed shared-cost pool and its complete eligible recipient frame. */
export const EvaluationSharedCostAllocationInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  tenantId: z.uuid(),
  studyId: z.uuid(),
  assignmentDigest: Digest,
  poolId: Id,
  payerRef: Id,
  resourceRef: Id,
  periodStartUtc: z.iso.datetime(),
  periodEndUtc: z.iso.datetime(),
  ledger: z.enum(["serving", "qualification"]),
  totalUsdMicros: NonnegativeMicros,
  eligibleTrialGridDigest: Digest,
  scopeDigest: Digest,
  driverRevision: Id,
  sourceEvidenceDigest: Digest,
  rows: z.array(z.strictObject({
    trial: TrialKeyV1,
    unitId: z.uuid(),
    driverUnits: DriverUnits,
    driverEvidenceDigest: Digest,
  })).min(1).max(100_000),
}).superRefine((value, ctx) => {
  if (Date.parse(value.periodEndUtc) <= Date.parse(value.periodStartUtc)) {
    ctx.addIssue({ code: "custom", path: ["periodEndUtc"], message: "Allocation period must have positive duration." });
  }
  if (value.rows.some((row) => row.trial.tenantId !== value.tenantId || row.trial.studyId !== value.studyId)) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "Every allocation recipient must belong to the pinned tenant and study." });
  }
  const keys = value.rows.map((row) => trialKey(row.trial));
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["rows"], message: "Allocation recipients must be unique." });
  if (!validTrialUnitAssignments(value.rows)) ctx.addIssue({ code: "custom", path: ["rows"], message: "Trial and assignment-unit pins must agree across matched arms." });
  if (!value.rows.some((row) => BigInt(row.driverUnits) > 0n)) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "At least one eligible recipient must have a positive allocation driver." });
  }
});

export const EvaluationSharedCostAllocationResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  tenantId: z.uuid(),
  studyId: z.uuid(),
  assignmentDigest: Digest,
  poolId: Id,
  payerRef: Id,
  resourceRef: Id,
  periodStartUtc: z.iso.datetime(),
  periodEndUtc: z.iso.datetime(),
  ledger: z.enum(["serving", "qualification"]),
  totalUsdMicros: NonnegativeMicros,
  eligibleTrialGridDigest: Digest,
  scopeDigest: Digest,
  driverRevision: Id,
  sourceEvidenceDigest: Digest,
  inputDigest: Digest,
  allocationMethod: z.literal("proportional_largest_remainder_integer_v1"),
  rows: z.array(z.strictObject({
    trial: TrialKeyV1,
    unitId: z.uuid(),
    driverUnits: DriverUnits,
    driverEvidenceDigest: Digest,
    allocatedUsdMicros: NonnegativeMicros,
  })).min(1).max(100_000),
  digest: Digest,
}).superRefine((value, ctx) => {
  if (Date.parse(value.periodEndUtc) <= Date.parse(value.periodStartUtc)) {
    ctx.addIssue({ code: "custom", path: ["periodEndUtc"], message: "Allocation period must have positive duration." });
  }
  const keys = value.rows.map((row) => trialKey(row.trial));
  if (new Set(keys).size !== keys.length || keys.some((key, index) => index > 0 && keys[index - 1]! >= key)) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "Allocation rows must be unique and canonically ordered." });
  }
  if (value.rows.some((row) => row.trial.tenantId !== value.tenantId || row.trial.studyId !== value.studyId)
    || value.rows.reduce((sum, row) => sum + BigInt(row.allocatedUsdMicros), 0n) !== BigInt(value.totalUsdMicros)) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "Allocation rows must match the pinned study and sum exactly to the pool total." });
  }
  if (!validTrialUnitAssignments(value.rows)) ctx.addIssue({ code: "custom", path: ["rows"], message: "Trial and assignment-unit pins must agree across matched arms." });
});

export const EvaluationSharedCostPoolRegistrationV1 = z.strictObject({
  poolId: Id,
  payerRef: Id,
  resourceRef: Id,
  periodStartUtc: z.iso.datetime(),
  periodEndUtc: z.iso.datetime(),
  ledger: z.enum(["serving", "qualification"]),
  totalUsdMicros: NonnegativeMicros,
  eligibleTrialGridDigest: Digest,
  scopeDigest: Digest,
  driverRevision: Id,
  sourceEvidenceDigest: Digest,
  assignmentDigest: Digest,
}).superRefine((value, ctx) => {
  if (Date.parse(value.periodEndUtc) <= Date.parse(value.periodStartUtc)) {
    ctx.addIssue({ code: "custom", path: ["periodEndUtc"], message: "Registered allocation period must have positive duration." });
  }
});

export const EvaluationCostStudyWithPoolsInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  directStudy: EvaluationCostStudyResultV1,
  assignedTrials: z.array(z.strictObject({ trial: TrialKeyV1, unitId: z.uuid() })).min(2).max(100_000),
  registeredPools: z.array(EvaluationSharedCostPoolRegistrationV1).max(10_000),
  sharedPoolAllocations: z.array(EvaluationSharedCostAllocationResultV1).max(10_000),
}).superRefine((value, ctx) => {
  if (!validTrialUnitAssignments(value.assignedTrials)) ctx.addIssue({ code: "custom", path: ["assignedTrials"], message: "Matched trial arms must retain one assignment-unit identity." });
});

export const EvaluationCostStudyWithPoolsArmTotalV1 = z.strictObject({
  armId: Id,
  assignedTrialCount: z.number().int().min(1).max(100_000),
  servingKnownMicros: NonnegativeMicros,
  servingLowerMicros: NonnegativeMicros,
  servingUpperMicros: NonnegativeMicros,
  servingSharedPoolMicros: NonnegativeMicros,
  qualificationKnownMicros: NonnegativeMicros,
  qualificationLowerMicros: NonnegativeMicros,
  qualificationUpperMicros: NonnegativeMicros,
  qualificationSharedPoolMicros: NonnegativeMicros,
});

export const EvaluationCostStudyWithPoolsResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  tenantId: z.uuid(),
  studyId: z.uuid(),
  assignmentDigest: Digest,
  trialGridDigest: Digest,
  directStudyDigest: Digest,
  sharedPoolEvidenceDigest: Digest,
  sharedPoolCount: z.number().int().min(0).max(10_000),
  pairedBlockCount: z.number().int().min(1).max(50_000),
  armTotals: z.array(EvaluationCostStudyWithPoolsArmTotalV1).min(2).max(12),
  interpretation: z.literal("descriptive_unweighted_totals_with_shared_pool_allocations_only"),
  digest: Digest,
}).superRefine((result, ctx) => {
  const armIds = result.armTotals.map((arm) => arm.armId);
  if (new Set(armIds).size !== armIds.length || armIds.some((arm, index) => index > 0 && armIds[index - 1]! >= arm)) {
    ctx.addIssue({ code: "custom", path: ["armTotals"], message: "Arm totals must use unique stable arm ordering." });
  }
  if (result.armTotals.some((arm) => arm.assignedTrialCount !== result.pairedBlockCount)) {
    ctx.addIssue({ code: "custom", path: ["armTotals"], message: "Each arm must include exactly one assigned cell per paired block." });
  }
});

function trialKey(trial: z.infer<typeof TrialKeyV1>): string {
  return [trial.tenantId, trial.studyId, trial.taskRevision, String(trial.replicate).padStart(7, "0"), trial.scenario, trial.arm].join("\u0000");
}

export type EvaluationAssignmentInput = z.infer<typeof EvaluationAssignmentInputV1>;
export type EvaluationAssignmentMaterialization = z.infer<typeof EvaluationAssignmentMaterializationV1>;
export type EvaluationCostCellInput = z.infer<typeof EvaluationCostCellInputV1>;
export type EvaluationCostCellResult = z.infer<typeof EvaluationCostCellResultV1>;
export type EvaluationCostPosting = z.infer<typeof EvaluationCostPostingV1>;
export type EvaluationCostStudyInput = z.infer<typeof EvaluationCostStudyInputV1>;
export type EvaluationCostStudyResult = z.infer<typeof EvaluationCostStudyResultV1>;
export type EvaluationSharedCostAllocationInput = z.infer<typeof EvaluationSharedCostAllocationInputV1>;
export type EvaluationSharedCostAllocationResult = z.infer<typeof EvaluationSharedCostAllocationResultV1>;
export type EvaluationSharedCostPoolRegistration = z.infer<typeof EvaluationSharedCostPoolRegistrationV1>;
export type EvaluationCostStudyWithPoolsInput = z.infer<typeof EvaluationCostStudyWithPoolsInputV1>;
export type EvaluationCostStudyWithPoolsResult = z.infer<typeof EvaluationCostStudyWithPoolsResultV1>;
export type EvaluationTrialKey = z.infer<typeof EvaluationTrialKeyV1>;
