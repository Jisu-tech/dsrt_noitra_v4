import {
  ReleaseLifecycleTransitionInputV1,
  type ReleaseLifecycleTransitionResult,
} from "@noitra/contracts/v1";

/**
 * Apply the N4-16 release lifecycle guard to a proposed transition.
 * Facts must come from current trusted authority/evidence readers. This is a
 * deterministic guard only: it does not persist events or authorize inference.
 */
export function guardReleaseLifecycleTransitionV1(value: unknown): ReleaseLifecycleTransitionResult | null {
  const parsed = ReleaseLifecycleTransitionInputV1.safeParse(value);
  if (!parsed.success) return null;
  const { state, action, facts } = parsed.data;
  const reject = (reason: ReleaseLifecycleTransitionResult["reason"]): ReleaseLifecycleTransitionResult => ({
    schemaVersion: 1, accepted: false, state, reason, interpretation: "transition_guard_only",
  });
  const accept = (next: ReleaseLifecycleTransitionResult["state"]): ReleaseLifecycleTransitionResult => ({
    schemaVersion: 1, accepted: true, state: next, reason: "TRANSITION_ALLOWED", interpretation: "transition_guard_only",
  });

  if (facts.evidenceInvalidated && state !== "REVOKED" && action !== "revoke") return reject("EVIDENCE_INVALIDATED");
  if (action === "revoke") return state === "REVOKED" ? reject("TRANSITION_NOT_ALLOWED") : accept("REVOKED");
  if (action === "hold") return state === "REVOKED" || state === "RECOVERY_VERIFIED"
    ? reject("TRANSITION_NOT_ALLOWED") : accept("HELD");
  if (action === "start_rollback") {
    if (state !== "APPROVED" && state !== "CANARY" && state !== "ENABLED" && state !== "HELD") return reject("TRANSITION_NOT_ALLOWED");
    return facts.rollbackBundleVerified ? accept("ROLLING_BACK") : reject("ROLLBACK_BUNDLE_INVALID");
  }
  if (action === "verify_recovery") {
    return state === "ROLLING_BACK" && facts.recoveryEvidencePassed
      ? accept("RECOVERY_VERIFIED") : reject(state === "ROLLING_BACK" ? "RECOVERY_EVIDENCE_MISSING" : "TRANSITION_NOT_ALLOWED");
  }
  if (state === "HELD" || state === "ROLLING_BACK" || state === "RECOVERY_VERIFIED" || state === "REVOKED") {
    return reject("TRANSITION_NOT_ALLOWED");
  }
  if (!facts.exactScope) return reject("SCOPE_MISMATCH");
  if (!facts.mandatoryGatesSatisfied) return reject("GATES_UNSATISFIED");
  if (!facts.approvalsCurrent) return reject("APPROVALS_INVALID");
  if (action === "approve") return state === "PROPOSED" ? accept("APPROVED") : reject("TRANSITION_NOT_ALLOWED");
  if (!facts.deploymentEnvironmentGuardPassed) return reject("ENVIRONMENT_GUARD_FAILED");
  if (action === "start_canary") return state === "APPROVED" ? accept("CANARY") : reject("TRANSITION_NOT_ALLOWED");
  if (action === "enable") {
    if (state !== "CANARY") return reject("TRANSITION_NOT_ALLOWED");
    return facts.canaryStageEvidencePassed ? accept("ENABLED") : reject("CANARY_EVIDENCE_MISSING");
  }
  return reject("TRANSITION_NOT_ALLOWED");
}
