import { digestJson } from "@noitra/admission";
import {
  RepairBudgetInputV1,
  RepairBudgetResultV1,
  type RepairBudgetResult,
} from "@noitra/contracts/v1";

/** Exact-vector budget and deadline preflight. This does not reserve funds or grant execution authority. */
export function assessRepairBudgetV1(inputValue: unknown): RepairBudgetResult {
  const parsed = RepairBudgetInputV1.safeParse(inputValue);
  if (!parsed.success) {
    const paths = new Set(parsed.error.issues.map((issue) => issue.path[0]));
    if (paths.has("deadlineUtc")) return ineligible("DEADLINE_EXCEEDED");
    if (paths.has("roundsCap")) return ineligible("ROUND_CAP_EXHAUSTED");
    if (paths.has("modelSendsCap")) return ineligible("MODEL_SEND_CAP_EXCEEDED");
    if (paths.has("additionalModelSends")) return ineligible("PROFILE_EGRESS_FORBIDDEN");
    return ineligible("INPUT_INVALID");
  }

  const input = parsed.data;
  // Stop ordering follows N4-10: reconcile unresolved effects before exhaustion or economic checks.
  if (input.unresolvedPotentialDispatch) return ineligible("UNRESOLVED_DISPATCH");
  if (input.roundsUsed >= input.roundsCap) return ineligible("ROUND_CAP_EXHAUSTED");
  if (input.modelSendsUsed + input.additionalModelSends > input.modelSendsCap) return ineligible("MODEL_SEND_CAP_EXCEEDED");
  if (input.profile !== "qualified" && input.additionalModelSends > 0) return ineligible("PROFILE_EGRESS_FORBIDDEN");
  if (Date.parse(input.nowUtc) >= Date.parse(input.deadlineUtc)
    || input.remainingWallUpperBoundMs > Date.parse(input.deadlineUtc) - Date.parse(input.nowUtc)) {
    return ineligible("DEADLINE_EXCEEDED");
  }
  if (!input.capacityComplete) return ineligible("CAPACITY_EVIDENCE_INCOMPLETE");
  if (!input.completionBoundsProven) return ineligible("COMPLETION_BOUND_UNPROVEN");

  for (const dimension of input.dimensions) {
    const availableAfterMandatory = BigInt(dimension.availableMicros) - BigInt(dimension.mandatoryUnallocatedMicros);
    if (availableAfterMandatory < 0n || BigInt(dimension.completePathUpperBoundMicros) > availableAfterMandatory) {
      return ineligible("BUDGET_EXCEEDED");
    }
  }

  const body = {
    schemaVersion: 1 as const,
    status: "eligible_within_evidence" as const,
    interpretation: "preflight_only" as const,
    inputDigest: digestJson(input),
    capacityEvidenceDigest: input.capacityEvidenceDigest,
    countersEvidenceDigest: input.countersEvidenceDigest,
  };
  const result = RepairBudgetResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : ineligible("INPUT_INVALID");
}

/** Replay a budget decision from the exact evidence projection; not a current-authority check. */
export function verifyRepairBudgetAssessmentV1(inputValue: unknown, resultValue: unknown): boolean {
  const result = RepairBudgetResultV1.safeParse(resultValue);
  if (!result.success || result.data.status !== "eligible_within_evidence") return false;
  const { digest, ...body } = result.data;
  if (digestJson(body) !== digest) return false;
  const replayed = assessRepairBudgetV1(inputValue);
  return replayed.status === "eligible_within_evidence" && replayed.digest === digest;
}

function ineligible(reason: Extract<RepairBudgetResult, { status: "ineligible" }> ["reason"]): RepairBudgetResult {
  return { schemaVersion: 1, status: "ineligible", reason };
}
