import type {
  EvaluationRegisteredGuardrailInput,
  EvaluationRegisteredGuardrailResult,
  NonzeroEventSentinelPsuInput,
  NonzeroEventSentinelPsuResult,
  ZeroEventSentinelPsuInput,
  ZeroEventSentinelPsuResult,
} from "@noitra/contracts/v1";

export type ZeroEventSentinelPsuAnalysisV1 =
  | { ok: false; reason: "INPUT_INVALID" | "OBSERVED_EVENT_REQUIRES_REGISTERED_NONZERO_METHOD" }
  | { ok: true; result: ZeroEventSentinelPsuResult };

export type NonzeroEventSentinelPsuAnalysisV1 =
  | { ok: false; reason: "INPUT_INVALID" }
  | { ok: true; result: NonzeroEventSentinelPsuResult };

export type NonzeroSentinelGuardrailBindingV1 =
  | { ok: false; reason: "INPUT_INVALID" | "SENTINEL_RESULT_INVALID" | "REGISTRATION_DIGEST_MISMATCH" | "SCOPE_MISMATCH" | "GATE_REQUIREMENT_MISMATCH" | "FINDING_ALREADY_PRESENT" }
  | { ok: true; registration: EvaluationRegisteredGuardrailInput };
export type ZeroSentinelGuardrailBindingV1 = NonzeroSentinelGuardrailBindingV1;

export type ReleaseApprovalSetResultV1 =
  | { ok: true; status: "verified_for_deployment_review"; interpretation: "approval_integrity_only"; releaseId: string; decisionDigest: string; scopeDigest: string; verifiedRoles: string[] }
  | { ok: false; reason: "INPUT_INVALID" | "DECISION_INVALID" | "DECISION_DIGEST_MISMATCH" | "SCOPE_MISMATCH"
      | "GATE_SET_MISMATCH" | "MANDATORY_GATE_NOT_SATISFIED" | "ROLE_POLICY_MISMATCH" | "DECISION_HELD" | "DECISION_EXPIRED"
      | "APPROVAL_SET_INCOMPLETE" | "APPROVAL_MISMATCH" | "APPROVER_NOT_INDEPENDENT" | "KEY_PROJECTION_INVALID"
      | "KEY_NOT_VALID" | "SIGNATURE_INVALID" };

export type ReleaseLifecycleTransitionResultV1 = {
  schemaVersion: 1;
  accepted: boolean;
  state: "PROPOSED" | "APPROVED" | "CANARY" | "ENABLED" | "HELD" | "ROLLING_BACK" | "RECOVERY_VERIFIED" | "REVOKED";
  reason: "TRANSITION_ALLOWED" | "TRANSITION_NOT_ALLOWED" | "SCOPE_MISMATCH" | "GATES_UNSATISFIED" | "APPROVALS_INVALID" | "ENVIRONMENT_GUARD_FAILED" | "CANARY_EVIDENCE_MISSING" | "ROLLBACK_BUNDLE_INVALID" | "RECOVERY_EVIDENCE_MISSING" | "EVIDENCE_INVALIDATED";
  interpretation: "transition_guard_only";
};

export type QualificationStudyLifecycleResultV1 = {
  schemaVersion: 1;
  accepted: boolean;
  state: "DRAFT" | "SEALED" | "RUNNING" | "PAUSED" | "CLOSED" | "SETTLED" | "SCORED" | "ANALYZED" | "REVOKED";
  reason: "TRANSITION_ALLOWED" | "TRANSITION_NOT_ALLOWED" | "APPROVALS_INVALID" | "REGISTRATION_NOT_FROZEN" | "DESIGN_OR_CONTAMINATION_INVALID" | "CAPS_NOT_RESERVED" | "SCHEDULE_INCOMPLETE" | "CONTROLS_UNQUALIFIED" | "PAUSE_NOT_AUTHORIZED" | "RESUME_OUT_OF_BOUNDS" | "ASSIGNMENTS_INCOMPLETE" | "CUTOFF_NOT_FROZEN" | "INVOICES_UNRECONCILED" | "SUSPENSE_UNJUSTIFIED" | "BLINDED_EVIDENCE_NOT_LOCKED" | "UNBLIND_NOT_APPROVED" | "ATTRITION_REPORT_MISSING" | "INDEPENDENT_REPLAY_INCOMPLETE";
  interpretation: "lifecycle_guard_only";
};

export declare function analyzeRegisteredGuardrailsV1(input: unknown): EvaluationRegisteredGuardrailResult | null;
export declare function digestRegisteredGuardrailSetV1(input: unknown): string | null;
export declare function verifyRegisteredGuardrailsV1(input: unknown, result: unknown): boolean;
export declare function analyzeZeroEventSentinelPsuV1(input: unknown): ZeroEventSentinelPsuAnalysisV1;
export declare function verifyZeroEventSentinelPsuV1(input: unknown, result: unknown): boolean;
export declare function analyzeNonzeroEventSentinelPsuV1(input: unknown): NonzeroEventSentinelPsuAnalysisV1;
export declare function verifyNonzeroEventSentinelPsuV1(input: unknown, result: unknown): boolean;
export declare function bindNonzeroSentinelToRegisteredGuardrailV1(
  registration: unknown, gateId: string, input: unknown, result: unknown,
): NonzeroSentinelGuardrailBindingV1;
export declare function bindZeroSentinelToRegisteredGuardrailV1(
  registration: unknown, gateId: string, input: unknown, result: unknown,
): ZeroSentinelGuardrailBindingV1;
export declare function releaseApprovalMessageV1(approvalBody: unknown): Uint8Array | null;
/** Verifies signed evidence integrity only; it is not a route, release, or deployment grant. */
export declare function verifyReleaseApprovalSetV1(input: {
  decision: unknown;
  approvals: unknown[];
  keys: unknown[];
  expectedScope: unknown;
  requiredGateIds: string[];
  requiredRoles: string[];
  nowUtc: string;
}): ReleaseApprovalSetResultV1;
/** Deterministic lifecycle guard only; it does not persist an event or authorize inference/deployment. */
export declare function guardReleaseLifecycleTransitionV1(input: unknown): ReleaseLifecycleTransitionResultV1 | null;
/** Deterministic study lifecycle guard only; it does not persist events or authorize provider execution. */
export declare function guardQualificationStudyTransitionV1(input: unknown): QualificationStudyLifecycleResultV1 | null;
