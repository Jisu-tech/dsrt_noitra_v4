import { canonicalJson, digestJson } from "@noitra/admission";
import {
  EvaluationCostCellInputV1,
  EvaluationCostCellResultV1,
  EvaluationCostStudyInputV1,
  EvaluationCostStudyResultV1,
  EvaluationTrialGridV1,
  EvaluationSharedCostAllocationInputV1,
  EvaluationSharedCostAllocationResultV1,
  EvaluationCostStudyWithPoolsInputV1,
  EvaluationCostStudyWithPoolsResultV1,
  type EvaluationCostStudyInput,
  type EvaluationCostStudyResult,
  type EvaluationCostCellResult,
  type EvaluationCostPosting,
  type EvaluationSharedCostAllocationResult,
  type EvaluationCostStudyWithPoolsResult,
} from "@noitra/contracts/v1";

function micros(value: string): bigint {
  return BigInt(value);
}

/** Digest a unique trial-key grid using canonical JSON keys sorted by UTF-16 code-unit order. */
export function digestEvaluationTrialGridV1(inputValue: unknown): string | null {
  const parsed = EvaluationTrialGridV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const trials = parsed.data;
  const first = trials[0]!;
  if (trials.some((trial) => trial.tenantId !== first.tenantId || trial.studyId !== first.studyId)) return null;
  const keys = trials.map((trial) => canonicalJson(trial)).sort();
  if (new Set(keys).size !== keys.length) return null;
  return digestJson(keys);
}

/**
 * Reconcile one assigned trial's exact billed components and explicit unresolved exposure.
 * The caller must obtain postings and receipt state from an authorized, content-addressed
 * evidence snapshot. This pure function does not certify source truth or calculate a claim.
 */
export function reconcileEvaluationCostCellV1(inputValue: unknown): EvaluationCostCellResult | null {
  const parsed = EvaluationCostCellInputV1.safeParse(inputValue);
  if (!parsed.success || canonicalJson(parsed.data.trial) !== canonicalJson(parsed.data.receipt.trial)) return null;
  const { trial, postings, receipt } = parsed.data;
  const sourceMap = new Map<string, EvaluationCostPosting>();
  let serving = 0n;
  let qualification = 0n;

  for (const posting of postings) {
    if (canonicalJson(posting.trial) !== canonicalJson(trial) || sourceMap.has(posting.sourceKey)) return null;
    sourceMap.set(posting.sourceKey, posting);
  }

  for (const posting of postings) {
    const amount = micros(posting.usdMicros);
    if (posting.adjustsSourceKey !== null) {
      const source = sourceMap.get(posting.adjustsSourceKey);
      if (!source || source.sourceKey === posting.sourceKey || source.adjustsSourceKey !== null
        || source.ledger !== posting.ledger || source.attemptId !== posting.attemptId) return null;
    } else if (amount < 0n) {
      // Credits and invoice corrections must identify the original source posting.
      return null;
    }
    if (posting.ledger === "serving") serving += amount;
    else qualification += amount;
  }

  if (serving < 0n || qualification < 0n) return null;
  const suspenseKeys = new Set(receipt.suspense.map((item) => item.sourceKey));
  if (postings.some((posting) => suspenseKeys.has(posting.sourceKey))) return null;
  const accountedSourceKeys = new Set([...sourceMap.keys(), ...suspenseKeys]);
  if (accountedSourceKeys.size !== receipt.expectedSourceKeys.length
    || receipt.expectedSourceKeys.some((sourceKey) => !accountedSourceKeys.has(sourceKey))) return null;
  const servingSuspense = receipt.suspense.filter((item) => item.ledger === "serving");
  const qualificationSuspense = receipt.suspense.filter((item) => item.ledger === "qualification");
  const servingLower = servingSuspense.reduce((total, item) => total + micros(item.lowerMicros), serving);
  const servingUpper = servingSuspense.reduce((total, item) => total + micros(item.upperMicros), serving);
  const qualificationLower = qualificationSuspense.reduce((total, item) => total + micros(item.lowerMicros), qualification);
  const qualificationUpper = qualificationSuspense.reduce((total, item) => total + micros(item.upperMicros), qualification);
  if (servingLower < 0n || qualificationLower < 0n) return null;
  const result = {
    schemaVersion: 1 as const,
    trial,
    evidenceDigest: digestJson({
      schemaVersion: 1,
      trial,
      postings: [...postings].sort((a, b) => a.sourceKey < b.sourceKey ? -1 : a.sourceKey > b.sourceKey ? 1 : 0),
      receipt,
    }),
    servingKnownMicros: serving.toString(),
    servingLowerMicros: servingLower.toString(),
    servingUpperMicros: servingUpper.toString(),
    qualificationLowerMicros: qualificationLower.toString(),
    qualificationUpperMicros: qualificationUpper.toString(),
    qualificationMicros: qualification.toString(),
    status: receipt.status,
    sourcePostingCount: postings.length,
    suspenseSourceCount: receipt.suspense.length,
  };
  return EvaluationCostCellResultV1.safeParse(result).success ? result : null;
}

/**
 * Join per-trial cost evidence to a trial grid pinned by the verified frozen assignment record.
 * The caller must authenticate that record and verify its trial-grid digest before invoking this
 * function. This emits unweighted descriptive totals only; it does not estimate claim bounds.
 */
export function joinEvaluationCostStudyV1(inputValue: unknown): EvaluationCostStudyResult | null {
  const parsed = EvaluationCostStudyInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const { armIds, frozenAssignmentDigest, frozenTrialGridDigest, assignedTrials, costCells } = parsed.data;
  const arms = [...armIds].sort();
  if (new Set(arms).size !== arms.length) return null;

  const first = assignedTrials[0]!;
  const sameStudy = (trial: (typeof assignedTrials)[number]) =>
    trial.tenantId === first.tenantId && trial.studyId === first.studyId;
  if (!assignedTrials.every(sameStudy) || !costCells.every((cell) => sameStudy(cell.trial))) return null;

  const assignmentByKey = new Map<string, (typeof assignedTrials)[number]>();
  const armsByBlock = new Map<string, Set<string>>();
  for (const trial of assignedTrials) {
    if (!arms.includes(trial.arm)) return null;
    const key = canonicalJson(trial);
    if (assignmentByKey.has(key)) return null;
    assignmentByKey.set(key, trial);
    const block = canonicalJson({
      tenantId: trial.tenantId,
      studyId: trial.studyId,
      taskRevision: trial.taskRevision,
      replicate: trial.replicate,
      scenario: trial.scenario,
    });
    const blockArms = armsByBlock.get(block) ?? new Set<string>();
    if (blockArms.has(trial.arm)) return null;
    blockArms.add(trial.arm);
    armsByBlock.set(block, blockArms);
  }
  if ([...armsByBlock.values()].some((blockArms) =>
    blockArms.size !== arms.length || arms.some((arm) => !blockArms.has(arm)))) return null;

  const cellsByKey = new Map<string, EvaluationCostCellResult>();
  for (const cell of costCells) {
    const key = canonicalJson(cell.trial);
    if (!assignmentByKey.has(key) || cellsByKey.has(key)) return null;
    cellsByKey.set(key, cell);
  }
  if (cellsByKey.size !== assignmentByKey.size) return null;

  type CostAccumulator = {
    assignedTrialCount: number;
    servingKnown: bigint;
    servingLower: bigint;
    servingUpper: bigint;
    qualificationKnown: bigint;
    qualificationLower: bigint;
    qualificationUpper: bigint;
  };
  const totals = new Map<string, CostAccumulator>();
  for (const arm of arms) totals.set(arm, {
    assignedTrialCount: 0,
    servingKnown: 0n,
    servingLower: 0n,
    servingUpper: 0n,
    qualificationKnown: 0n,
    qualificationLower: 0n,
    qualificationUpper: 0n,
  });
  for (const [key, trial] of assignmentByKey) {
    const cell = cellsByKey.get(key)!;
    const total = totals.get(trial.arm)!;
    total.assignedTrialCount += 1;
    total.servingKnown += micros(cell.servingKnownMicros);
    total.servingLower += micros(cell.servingLowerMicros);
    total.servingUpper += micros(cell.servingUpperMicros);
    total.qualificationKnown += micros(cell.qualificationMicros);
    total.qualificationLower += micros(cell.qualificationLowerMicros);
    total.qualificationUpper += micros(cell.qualificationUpperMicros);
  }

  if (digestEvaluationTrialGridV1(assignedTrials) !== frozenTrialGridDigest) return null;
  const result = {
    schemaVersion: 1 as const,
    tenantId: first.tenantId,
    studyId: first.studyId,
    assignmentDigest: frozenAssignmentDigest,
    trialGridDigest: frozenTrialGridDigest,
    evidenceDigest: digestJson([...cellsByKey.entries()]
      .map(([key, cell]) => [key, cell.evidenceDigest] as const)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)),
    armTotals: arms.map((armId) => {
      const value = totals.get(armId)!;
      return {
        armId,
        assignedTrialCount: value.assignedTrialCount,
        servingKnownMicros: value.servingKnown.toString(),
        servingLowerMicros: value.servingLower.toString(),
        servingUpperMicros: value.servingUpper.toString(),
        qualificationKnownMicros: value.qualificationKnown.toString(),
        qualificationLowerMicros: value.qualificationLower.toString(),
        qualificationUpperMicros: value.qualificationUpper.toString(),
      };
    }),
    pairedBlockCount: armsByBlock.size,
    interpretation: "descriptive_unweighted_totals_only" as const,
  };
  return EvaluationCostStudyResultV1.safeParse(result).success ? result : null;
}

/**
 * Allocate one sealed shared-cost pool across its complete pinned eligible frame.
 * Integer micros are conserved exactly using deterministic largest-remainder rounding.
 * This only performs allocation arithmetic; the caller must authenticate source, scope,
 * driver, and eligible-frame evidence before invoking it.
 */
export function allocateEvaluationSharedCostPoolV1(inputValue: unknown): EvaluationSharedCostAllocationResult | null {
  const parsed = EvaluationSharedCostAllocationInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const input = parsed.data;
  if (digestEvaluationTrialGridV1(input.rows.map((row) => row.trial)) !== input.eligibleTrialGridDigest) return null;

  const rows = input.rows.map((row) => ({
    ...row,
    key: studyTrialKey(row.trial),
    driver: BigInt(row.driverUnits),
    allocated: 0n,
    remainder: 0n,
  })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const driverTotal = rows.reduce((sum, row) => sum + row.driver, 0n);
  if (driverTotal <= 0n) return null;
  const total = BigInt(input.totalUsdMicros);
  let allocated = 0n;
  for (const row of rows) {
    const numerator = total * row.driver;
    row.allocated = numerator / driverTotal;
    row.remainder = numerator % driverTotal;
    allocated += row.allocated;
  }
  const residual = total - allocated;
  if (residual < 0n || residual > BigInt(rows.length)) return null;
  const residualOrder = [...rows].sort((a, b) => a.remainder > b.remainder ? -1
    : a.remainder < b.remainder ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (let index = 0; index < Number(residual); index += 1) residualOrder[index]!.allocated += 1n;

  const body = {
    schemaVersion: 1 as const,
    tenantId: input.tenantId,
    studyId: input.studyId,
    assignmentDigest: input.assignmentDigest,
    poolId: input.poolId,
    payerRef: input.payerRef,
    resourceRef: input.resourceRef,
    periodStartUtc: input.periodStartUtc,
    periodEndUtc: input.periodEndUtc,
    ledger: input.ledger,
    totalUsdMicros: input.totalUsdMicros,
    eligibleTrialGridDigest: input.eligibleTrialGridDigest,
    scopeDigest: input.scopeDigest,
    driverRevision: input.driverRevision,
    sourceEvidenceDigest: input.sourceEvidenceDigest,
    inputDigest: digestJson(input),
    allocationMethod: "proportional_largest_remainder_integer_v1" as const,
    rows: rows.map(({ trial, unitId, driverUnits, driverEvidenceDigest, allocated: amount }) => ({
      trial, unitId, driverUnits, driverEvidenceDigest, allocatedUsdMicros: amount.toString(),
    })),
  };
  const result = { ...body, digest: digestJson(body) };
  return EvaluationSharedCostAllocationResultV1.safeParse(result).success ? result : null;
}

/** Rebuild and byte-canonically compare a shared-pool allocation for offline replay. */
export function verifyEvaluationSharedCostPoolAllocationV1(inputValue: unknown, resultValue: unknown): boolean {
  const stored = EvaluationSharedCostAllocationResultV1.safeParse(resultValue);
  if (!stored.success) return false;
  const replayed = allocateEvaluationSharedCostPoolV1(inputValue);
  return replayed !== null && digestJson(replayed) === digestJson(stored.data);
}

function studyTrialKey(trial: EvaluationCostStudyInput["assignedTrials"][number]): string {
  return [trial.tenantId, trial.studyId, trial.taskRevision, String(trial.replicate).padStart(7, "0"), trial.scenario, trial.arm].join("\u0000");
}

/**
 * Join previously allocated shared pools into the direct-cost study totals.
 * Every registered pool must have exactly one digest-valid allocation over its declared frame,
 * and every allocated trial must be assigned. This does not authenticate invoice or manifest signatures.
 */
export function joinEvaluationCostStudyWithSharedPoolsV1(inputValue: unknown): EvaluationCostStudyWithPoolsResult | null {
  const parsed = EvaluationCostStudyWithPoolsInputV1.safeParse(inputValue);
  if (!parsed.success) return null;
  const { directStudy, assignedTrials, registeredPools, sharedPoolAllocations } = parsed.data;
  const assignedTrialKeys = assignedTrials.map((item) => item.trial);
  if (directStudy.tenantId !== assignedTrialKeys[0]!.tenantId || directStudy.studyId !== assignedTrialKeys[0]!.studyId
    || assignedTrials.some(({ trial }) => trial.tenantId !== directStudy.tenantId || trial.studyId !== directStudy.studyId)
    || digestEvaluationTrialGridV1(assignedTrialKeys) !== directStudy.trialGridDigest) return null;

  const assigned = new Map(assignedTrials.map(({ trial, unitId }) => [canonicalJson(trial), { trial, unitId }]));
  const armIds = directStudy.armTotals.map((item) => item.armId);
  if (assigned.size !== assignedTrials.length || assignedTrials.some(({ trial }) => !armIds.includes(trial.arm))) return null;
  const sharedByArm = new Map(armIds.map((armId) => [armId, {
    serving: 0n, qualification: 0n,
  }]));
  const poolIdentities = new Set<string>();
  const allocationDigests: string[] = [];
  const registrations = new Map(registeredPools.map((pool) => [
    [pool.poolId, pool.payerRef, pool.resourceRef, pool.periodStartUtc, pool.periodEndUtc, pool.ledger].join("\u0000"), pool,
  ]));
  if (registrations.size !== registeredPools.length || registrations.size !== sharedPoolAllocations.length) return null;

  for (const allocation of sharedPoolAllocations) {
    const { digest, ...body } = allocation;
    const poolIdentity = [allocation.poolId, allocation.payerRef, allocation.resourceRef,
      allocation.periodStartUtc, allocation.periodEndUtc, allocation.ledger].join("\u0000");
    const registration = registrations.get(poolIdentity);
    if (digestJson(body) !== digest
      || allocation.tenantId !== directStudy.tenantId || allocation.studyId !== directStudy.studyId
      || allocation.assignmentDigest !== directStudy.assignmentDigest
      || digestEvaluationTrialGridV1(allocation.rows.map((row) => row.trial)) !== allocation.eligibleTrialGridDigest
      || !registration || registration.payerRef !== allocation.payerRef || registration.resourceRef !== allocation.resourceRef
      || registration.totalUsdMicros !== allocation.totalUsdMicros
      || registration.eligibleTrialGridDigest !== allocation.eligibleTrialGridDigest
      || registration.scopeDigest !== allocation.scopeDigest || registration.driverRevision !== allocation.driverRevision
      || registration.sourceEvidenceDigest !== allocation.sourceEvidenceDigest
      || registration.assignmentDigest !== allocation.assignmentDigest) return null;
    if (poolIdentities.has(poolIdentity)) return null;
    poolIdentities.add(poolIdentity);
    allocationDigests.push(digest);
    for (const row of allocation.rows) {
      const assignment = assigned.get(canonicalJson(row.trial));
      if (!assignment || assignment.unitId !== row.unitId) return null;
      const target = sharedByArm.get(assignment.trial.arm);
      if (!target) return null;
      if (allocation.ledger === "serving") target.serving += BigInt(row.allocatedUsdMicros);
      else target.qualification += BigInt(row.allocatedUsdMicros);
    }
  }

  const totals = directStudy.armTotals.map((arm) => {
    const shared = sharedByArm.get(arm.armId)!;
    return {
      armId: arm.armId,
      assignedTrialCount: arm.assignedTrialCount,
      servingKnownMicros: (BigInt(arm.servingKnownMicros) + shared.serving).toString(),
      servingLowerMicros: (BigInt(arm.servingLowerMicros) + shared.serving).toString(),
      servingUpperMicros: (BigInt(arm.servingUpperMicros) + shared.serving).toString(),
      servingSharedPoolMicros: shared.serving.toString(),
      qualificationKnownMicros: (BigInt(arm.qualificationKnownMicros) + shared.qualification).toString(),
      qualificationLowerMicros: (BigInt(arm.qualificationLowerMicros) + shared.qualification).toString(),
      qualificationUpperMicros: (BigInt(arm.qualificationUpperMicros) + shared.qualification).toString(),
      qualificationSharedPoolMicros: shared.qualification.toString(),
    };
  });
  const body = {
    schemaVersion: 1 as const,
    tenantId: directStudy.tenantId,
    studyId: directStudy.studyId,
    assignmentDigest: directStudy.assignmentDigest,
    trialGridDigest: directStudy.trialGridDigest,
    directStudyDigest: digestJson(directStudy),
    sharedPoolEvidenceDigest: digestJson([...allocationDigests].sort()),
    sharedPoolCount: poolIdentities.size,
    pairedBlockCount: directStudy.pairedBlockCount,
    armTotals: totals,
    interpretation: "descriptive_unweighted_totals_with_shared_pool_allocations_only" as const,
  };
  const result = { ...body, digest: digestJson(body) };
  return EvaluationCostStudyWithPoolsResultV1.safeParse(result).success ? result : null;
}
