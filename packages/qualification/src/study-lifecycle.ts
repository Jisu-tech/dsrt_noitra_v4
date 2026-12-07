import {
  QualificationStudyLifecycleInputV1,
  type QualificationStudyLifecycleResult,
} from "@noitra/contracts/v1";

/** Deterministic N4-16 study lifecycle checks; this function neither persists nor authorizes provider execution. */
export function guardQualificationStudyTransitionV1(value: unknown): QualificationStudyLifecycleResult | null {
  const parsed = QualificationStudyLifecycleInputV1.safeParse(value);
  if (!parsed.success) return null;
  const { state, action, facts } = parsed.data;
  const reject = (reason: QualificationStudyLifecycleResult["reason"]): QualificationStudyLifecycleResult => ({
    schemaVersion: 1, accepted: false, state, reason, interpretation: "lifecycle_guard_only",
  });
  const accept = (next: QualificationStudyLifecycleResult["state"]): QualificationStudyLifecycleResult => ({
    schemaVersion: 1, accepted: true, state: next, reason: "TRANSITION_ALLOWED", interpretation: "lifecycle_guard_only",
  });

  if (action === "revoke") return state === "REVOKED" ? reject("TRANSITION_NOT_ALLOWED") : accept("REVOKED");
  if (state === "REVOKED" || state === "ANALYZED") return reject("TRANSITION_NOT_ALLOWED");
  if (action === "seal") {
    if (state !== "DRAFT") return reject("TRANSITION_NOT_ALLOWED");
    if (!facts.dualApprovalsValid) return reject("APPROVALS_INVALID");
    if (!facts.registrationFrozen) return reject("REGISTRATION_NOT_FROZEN");
    return facts.designAndContaminationValid ? accept("SEALED") : reject("DESIGN_OR_CONTAMINATION_INVALID");
  }
  if (action === "start") {
    if (state !== "SEALED") return reject("TRANSITION_NOT_ALLOWED");
    if (!facts.fullScheduleMaterialized) return reject("SCHEDULE_INCOMPLETE");
    if (!facts.controlsQualified) return reject("CONTROLS_UNQUALIFIED");
    return facts.exposureCapsReserved ? accept("RUNNING") : reject("CAPS_NOT_RESERVED");
  }
  if (action === "pause") return state === "RUNNING" && facts.safePauseAuthorized
    ? accept("PAUSED") : reject(state === "RUNNING" ? "PAUSE_NOT_AUTHORIZED" : "TRANSITION_NOT_ALLOWED");
  if (action === "resume") return state === "PAUSED" && facts.resumeWithinScheduleAndCaps
    ? accept("RUNNING") : reject(state === "PAUSED" ? "RESUME_OUT_OF_BOUNDS" : "TRANSITION_NOT_ALLOWED");
  if (action === "close") {
    if (state !== "RUNNING" && state !== "PAUSED") return reject("TRANSITION_NOT_ALLOWED");
    if (!facts.allAssignedCellsAccounted) return reject("ASSIGNMENTS_INCOMPLETE");
    return facts.cutoffFrozen ? accept("CLOSED") : reject("CUTOFF_NOT_FROZEN");
  }
  if (action === "settle") {
    if (state !== "CLOSED") return reject("TRANSITION_NOT_ALLOWED");
    if (!facts.invoicesReconciled) return reject("INVOICES_UNRECONCILED");
    return facts.suspenseJustified ? accept("SETTLED") : reject("SUSPENSE_UNJUSTIFIED");
  }
  if (action === "score") {
    if (state !== "SETTLED") return reject("TRANSITION_NOT_ALLOWED");
    if (!facts.blindedEvidenceLocked) return reject("BLINDED_EVIDENCE_NOT_LOCKED");
    if (!facts.unblindApproved) return reject("UNBLIND_NOT_APPROVED");
    return facts.attritionReportComplete ? accept("SCORED") : reject("ATTRITION_REPORT_MISSING");
  }
  if (action === "analyze") return state === "SCORED" && facts.independentReplayComplete
    ? accept("ANALYZED") : reject(state === "SCORED" ? "INDEPENDENT_REPLAY_INCOMPLETE" : "TRANSITION_NOT_ALLOWED");
  return reject("TRANSITION_NOT_ALLOWED");
}
