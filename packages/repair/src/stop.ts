import { digestJson } from "@noitra/admission";
import {
  RepairProgressAssessmentResultV1,
  RepairStopAssessmentInputV1,
  RepairStopAssessmentResultV1,
  type RepairStopReason,
  type RepairStopAssessmentResult,
} from "@noitra/contracts/v1";
import { verifyRepairProgressAssessmentV1 } from "./progress.js";

/** Apply the N4-10 stop priority to bounded current-state evidence. Clear means plan preflight only. */
export function assessRepairStopConditionsV1(inputValue: unknown): RepairStopAssessmentResult {
  const parsed = RepairStopAssessmentInputV1.safeParse(inputValue);
  if (!parsed.success) return unavailable("INPUT_INVALID");
  const input = parsed.data;
  const progressResult = input.progressAssessment === null
    ? null : RepairProgressAssessmentResultV1.safeParse(input.progressAssessment.result);
  const progressStatus = input.progressAssessment === null ? "not_applicable"
    : progressResult?.success && verifyRepairProgressAssessmentV1(input.progressAssessment.input, input.progressAssessment.result)
      ? progressResult.data.status : "unavailable";
  const decisionReason = firstStopReason(input, progressStatus);
  const inputDigest = digestJson(input);

  if (decisionReason === null) {
    if (progressStatus === "full_eligible" && progressResult?.success && progressResult.data.status !== "unavailable") {
      const body = {
        schemaVersion: 1 as const,
        status: "already_eligible" as const,
        interpretation: "repair_not_required_projection_only" as const,
        inputDigest,
        evidenceDigest: input.evidenceDigest,
        progressAssessmentDigest: progressResult.data.digest,
        evaluationDigest: progressResult.data.successorEvaluationDigest,
      };
      const result = RepairStopAssessmentResultV1.safeParse({ ...body, digest: digestJson(body) });
      return result.success ? result.data : unavailable("INPUT_INVALID");
    }
    const body = {
      schemaVersion: 1 as const,
      status: "clear_for_plan" as const,
      interpretation: "preflight_only" as const,
      inputDigest,
      evidenceDigest: input.evidenceDigest,
      recipeSelectionDigest: input.recipeSelectionDigest!,
      budgetAssessmentDigest: input.budgetAssessmentDigest!,
    };
    const result = RepairStopAssessmentResultV1.safeParse({ ...body, digest: digestJson(body) });
    return result.success ? result.data : unavailable("INPUT_INVALID");
  }

  const awaiting = decisionReason === "REPAIR_EFFECT_UNRESOLVED" ? input.awaitingAttemptIds : [];
  const fallbackAllowed = ![
    "REPAIR_POLICY_BLOCKED", "REPAIR_CANCELLED", "REPAIR_INVALID_INPUT", "REPAIR_SCOPE_UNAVAILABLE", "REPAIR_EFFECT_UNRESOLVED",
  ].includes(decisionReason) && input.fallback !== null
    && input.fallback.authorizationCurrent && input.fallback.exactScopeMatches && input.fallback.currentReceiptsPass;
  const decision = awaiting.length > 0
    ? { kind: "reconcile" as const, reason: "REPAIR_EFFECT_UNRESOLVED" as const, awaitingAttemptIds: awaiting }
    : {
      kind: "stop" as const,
      reason: decisionReason,
      ...(fallbackAllowed && input.fallback ? { fallbackEvaluationDigest: input.fallback.evaluationDigest } : {}),
    };
  const body = {
    schemaVersion: 1 as const,
    status: "stopped" as const,
    interpretation: "ordered_stop_projection_only" as const,
    inputDigest,
    evidenceDigest: input.evidenceDigest,
    decision,
  };
  const result = RepairStopAssessmentResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : unavailable("INPUT_INVALID");
}

export function verifyRepairStopAssessmentV1(inputValue: unknown, resultValue: unknown): boolean {
  const parsed = RepairStopAssessmentResultV1.safeParse(resultValue);
  if (!parsed.success) return false;
  if (parsed.data.status === "unavailable") {
    const replayed = assessRepairStopConditionsV1(inputValue);
    return replayed.status === "unavailable" && replayed.reason === parsed.data.reason;
  }
  const { digest, ...body } = parsed.data;
  if (digestJson(body) !== digest) return false;
  const replayed = assessRepairStopConditionsV1(inputValue);
  return replayed.status === parsed.data.status && replayed.digest === digest;
}

function firstStopReason(input: {
  policyAllowsRepair: boolean; cancelled: boolean; subjectValid: boolean; scopeAvailable: boolean;
  unresolvedEffect: boolean; awaitingAttemptIds: string[]; roundsUsed: number; roundsCap: number;
  affectedNodes: number; affectedNodeCap: number; modelSendsUsed: number; modelSendsRequired: number; modelSendsCap: number;
  evidenceRoundsUsed: number; evidenceRoundsRequired: number; evidenceRoundsCap: number;
  budgetEligible: boolean; deadlineEligible: boolean; verifierAvailable: boolean; eligibleRecipeAvailable: boolean;
}, progressStatus: "not_applicable" | "full_eligible" | "progressed" | "no_progress" | "unavailable"): RepairStopReason | null {
  if (!input.policyAllowsRepair) return "REPAIR_POLICY_BLOCKED";
  if (input.cancelled) return "REPAIR_CANCELLED";
  if (!input.subjectValid) return "REPAIR_INVALID_INPUT";
  if (!input.scopeAvailable) return "REPAIR_SCOPE_UNAVAILABLE";
  if (input.unresolvedEffect) return "REPAIR_EFFECT_UNRESOLVED";
  if (progressStatus === "full_eligible") return null;
  if (input.roundsUsed >= input.roundsCap || input.affectedNodes > input.affectedNodeCap
    || input.modelSendsUsed + input.modelSendsRequired > input.modelSendsCap
    || input.evidenceRoundsUsed + input.evidenceRoundsRequired > input.evidenceRoundsCap) return "REPAIR_EXHAUSTED";
  if (progressStatus === "no_progress") return "REPAIR_NO_PROGRESS";
  if (!input.budgetEligible) return "REPAIR_BUDGET_EXCEEDED";
  if (!input.deadlineEligible) return "REPAIR_DEADLINE_EXCEEDED";
  if (!input.verifierAvailable || progressStatus === "unavailable") return "REPAIR_VERIFY_UNAVAILABLE";
  if (!input.eligibleRecipeAvailable) return "REPAIR_NO_ELIGIBLE_RECIPE";
  return null;
}

function unavailable(reason: "INPUT_INVALID"): RepairStopAssessmentResult {
  return { schemaVersion: 1, status: "unavailable", reason };
}
