import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import { ContextJobClaimV1, ContextJobPreparationV1, type ContextJobClaimV1 as ContextJobClaim } from "@noitra/contracts/v1";
import { sealIntakeV1 } from "@noitra/intake";

export type ContextJobPreparationValidationV1 =
  | { ok: true; claim: ContextJobClaim; preparation: ReturnType<typeof ContextJobPreparationV1.parse> }
  | { ok: false; reason: "CLAIM_INVALID" | "PREPARATION_INVALID" | "LEASE_BINDING_MISMATCH" | "INPUT_DIGEST_MISMATCH" | "ASSESSMENT_DIGEST_MISMATCH" | "TASK_SOURCE_DIGEST_MISMATCH" };

/** Validate a database preparation response against the exact context-job lease and sealed source bytes. */
export function validateContextJobPreparationV1(claimValue: unknown, preparationValue: unknown): ContextJobPreparationValidationV1 {
  const claimResult = ContextJobClaimV1.safeParse(claimValue);
  if (!claimResult.success) return { ok: false, reason: "CLAIM_INVALID" };
  const preparationResult = ContextJobPreparationV1.safeParse(preparationValue);
  if (!preparationResult.success) return { ok: false, reason: "PREPARATION_INVALID" };
  const claim = claimResult.data;
  const preparation = preparationResult.data;
  if (preparation.workspaceId !== claim.workspaceId || preparation.runId !== claim.runId
    || preparation.jobId !== claim.jobId || preparation.laneId !== claim.laneId
    || preparation.stageGeneration !== claim.stageGeneration || preparation.fence !== claim.fence
    || preparation.inputDigest !== claim.inputDigest || preparation.assessment.digest !== claim.assessmentDigest
    || preparation.policyRevisionId !== claim.policyRevisionId
    || preparation.taxonomyRevisionId !== claim.taxonomyRevisionId) {
    return { ok: false, reason: "LEASE_BINDING_MISMATCH" };
  }
  const sealed = sealIntakeV1(preparation.inputBody);
  if (!sealed.ok || sealed.intake.digest !== preparation.inputDigest) return { ok: false, reason: "INPUT_DIGEST_MISMATCH" };
  if (digestJson(preparation.assessment.body) !== preparation.assessment.digest) {
    return { ok: false, reason: "ASSESSMENT_DIGEST_MISMATCH" };
  }
  const promptDigest = createHash("sha256").update(preparation.inputBody.originalText, "utf8").digest("hex");
  if (preparation.source.representationDigest !== promptDigest) return { ok: false, reason: "TASK_SOURCE_DIGEST_MISMATCH" };
  return { ok: true, claim, preparation };
}
