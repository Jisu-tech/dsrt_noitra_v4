import { digestJson } from "@noitra/admission";
import {
  RepairDecisionV1,
  RepairFailureFingerprintInputV1,
  RepairPlanBodyV1,
  RepairPlanV1,
  type RepairDecision,
  type RepairFailureFingerprintInput,
  type RepairPlan,
} from "@noitra/contracts/v1";

/** Stable semantic failure fingerprint; attempt IDs, timestamps and successor content are excluded by schema. */
export function digestRepairFailureFingerprintV1(value: unknown): string | null {
  const input = RepairFailureFingerprintInputV1.safeParse(value);
  return input.success ? digestJson(input.data) : null;
}

/** Seal a fully validated repair plan. A digest does not grant execution authority. */
export function sealRepairPlanV1(value: unknown): RepairPlan | null {
  const body = RepairPlanBodyV1.safeParse(value);
  return body.success ? { schemaVersion: 1, body: body.data, digest: digestJson(body.data) } : null;
}

/** Verify canonical repair-plan integrity only; durable policy, budget and binding checks remain external. */
export function verifyRepairPlanV1(value: unknown): RepairPlan | null {
  const plan = RepairPlanV1.safeParse(value);
  if (!plan.success || digestJson(plan.data.body) !== plan.data.digest) return null;
  return plan.data;
}

/** Parse a decision projection; only the committed N4-07 binding may make a plan executable. */
export function validateRepairDecisionV1(value: unknown): RepairDecision | null {
  const decision = RepairDecisionV1.safeParse(value);
  return decision.success ? decision.data : null;
}

export { computeRepairImpactV1, verifyRepairImpactV1 } from "./impact.js";
export { assessRepairBudgetV1, verifyRepairBudgetAssessmentV1 } from "./budget.js";
export { selectRepairRecipeV1, verifyRepairRecipeSelectionV1 } from "./recipes.js";
export { digestRepairReusableArtifactLineageV1, verifyRepairReuseClaimV1, verifyRepairReuseAssessmentV1 } from "./reuse.js";
export { assessRepairStopConditionsV1, verifyRepairStopAssessmentV1 } from "./stop.js";
export { assessRepairProgressV1, verifyRepairProgressAssessmentV1 } from "./progress.js";
export { applyRepairTextPatchV1 } from "./text-patch.js";
export type { RepairTextEditV1 } from "./text-patch.js";
export type { RepairTextPatchRequest, RepairTextPatchResult } from "./text-patch.js";

export type { RepairFailureFingerprintInput };
