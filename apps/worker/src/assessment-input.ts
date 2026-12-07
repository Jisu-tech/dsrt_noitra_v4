import { AssessmentInputReadV1, type AssessmentInputReadV1 as AssessmentInputRead, type SealedIntakeV1 } from "@noitra/contracts/v1";
import { sealIntakeV1 } from "@noitra/intake";

export type AssessmentLeaseIdentity = Pick<AssessmentInputRead,
  "workspaceId" | "runId" | "jobId" | "jobKind" | "laneId" | "laneKind" | "stageGeneration" | "fence" | "inputDigest" | "policyRevisionId" | "taxonomyRevisionId"
>;

export type AssessmentInputValidation =
  | { ok: true; command: AssessmentInputRead; intake: SealedIntakeV1 }
  | { ok: false; reason: "INPUT_READ_INVALID" | "LEASE_BINDING_MISMATCH" | "INPUT_DIGEST_MISMATCH" };

function counterText(value: string | number): string | null {
  if (typeof value === "string") return /^[1-9][0-9]{0,23}$/.test(value) ? value : null;
  return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

/** Validate a worker read against its claimed lease and recompute the canonical snapshot digest. */
export function validateAssessmentInputReadV1(value: unknown, expected: AssessmentLeaseIdentity): AssessmentInputValidation {
  const parsed = AssessmentInputReadV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "INPUT_READ_INVALID" };
  const command = parsed.data;
  const expectedFence = counterText(expected.fence);
  const expectedGeneration = counterText(expected.stageGeneration);
  if (!expectedFence || !expectedGeneration
    || command.workspaceId !== expected.workspaceId
    || command.runId !== expected.runId
    || command.jobId !== expected.jobId
    || command.jobKind !== expected.jobKind
    || command.laneId !== expected.laneId
    || command.laneKind !== expected.laneKind
    || command.stageGeneration !== expectedGeneration
    || command.fence !== expectedFence
    || command.inputDigest !== expected.inputDigest
    || command.policyRevisionId !== expected.policyRevisionId
    || command.taxonomyRevisionId !== expected.taxonomyRevisionId) {
    return { ok: false, reason: "LEASE_BINDING_MISMATCH" };
  }
  const sealed = sealIntakeV1(command.inputPayload);
  if (!sealed.ok || sealed.intake.digest !== command.inputDigest) return { ok: false, reason: "INPUT_DIGEST_MISMATCH" };
  return { ok: true, command, intake: sealed.intake };
}
