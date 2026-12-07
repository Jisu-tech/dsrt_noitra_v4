import { z } from "zod";

export const QualificationStudyLifecycleInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  state: z.enum(["DRAFT", "SEALED", "RUNNING", "PAUSED", "CLOSED", "SETTLED", "SCORED", "ANALYZED", "REVOKED"]),
  action: z.enum(["seal", "start", "pause", "resume", "close", "settle", "score", "analyze", "revoke"]),
  facts: z.strictObject({
    dualApprovalsValid: z.boolean(),
    registrationFrozen: z.boolean(),
    designAndContaminationValid: z.boolean(),
    exposureCapsReserved: z.boolean(),
    fullScheduleMaterialized: z.boolean(),
    controlsQualified: z.boolean(),
    safePauseAuthorized: z.boolean(),
    resumeWithinScheduleAndCaps: z.boolean(),
    allAssignedCellsAccounted: z.boolean(),
    cutoffFrozen: z.boolean(),
    invoicesReconciled: z.boolean(),
    suspenseJustified: z.boolean(),
    blindedEvidenceLocked: z.boolean(),
    unblindApproved: z.boolean(),
    attritionReportComplete: z.boolean(),
    independentReplayComplete: z.boolean(),
  }),
});

export const QualificationStudyLifecycleResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  accepted: z.boolean(),
  state: z.enum(["DRAFT", "SEALED", "RUNNING", "PAUSED", "CLOSED", "SETTLED", "SCORED", "ANALYZED", "REVOKED"]),
  reason: z.enum(["TRANSITION_ALLOWED", "TRANSITION_NOT_ALLOWED", "APPROVALS_INVALID", "REGISTRATION_NOT_FROZEN", "DESIGN_OR_CONTAMINATION_INVALID", "CAPS_NOT_RESERVED", "SCHEDULE_INCOMPLETE", "CONTROLS_UNQUALIFIED", "PAUSE_NOT_AUTHORIZED", "RESUME_OUT_OF_BOUNDS", "ASSIGNMENTS_INCOMPLETE", "CUTOFF_NOT_FROZEN", "INVOICES_UNRECONCILED", "SUSPENSE_UNJUSTIFIED", "BLINDED_EVIDENCE_NOT_LOCKED", "UNBLIND_NOT_APPROVED", "ATTRITION_REPORT_MISSING", "INDEPENDENT_REPLAY_INCOMPLETE"]),
  interpretation: z.literal("lifecycle_guard_only"),
});

export type QualificationStudyLifecycleInput = z.infer<typeof QualificationStudyLifecycleInputV1>;
export type QualificationStudyLifecycleResult = z.infer<typeof QualificationStudyLifecycleResultV1>;
