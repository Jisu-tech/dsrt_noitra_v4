import { digestJson } from "@noitra/admission";
import {
  RepairReusableArtifactLineageBodyV1,
  RepairReuseVerificationInputV1,
  RepairReuseVerificationResultV1,
  type RepairReuseVerificationResult,
} from "@noitra/contracts/v1";

/** Verify exact reuse lineage and passed gate receipts in the supplied projection; this is not source authentication. */
export function verifyRepairReuseClaimV1(inputValue: unknown): RepairReuseVerificationResult {
  const parsed = RepairReuseVerificationInputV1.safeParse(inputValue);
  if (!parsed.success) return unavailable("INPUT_INVALID");
  const input = parsed.data;
  const { claim, current } = input;

  if (digestRepairReusableArtifactLineageV1(lineageBodyFromClaim(claim)) !== claim.lineageDigest) return unavailable("LINEAGE_INVALID");
  const now = Date.parse(input.nowUtc);
  if (now < Date.parse(claim.verifiedAtUtc) || now >= Date.parse(claim.expiresAtUtc)) return unavailable("EXPIRED");
  if (current.invalidatedNodeIds.includes(claim.nodeId)) return unavailable("INVALIDATED_NODE");

  if (claim.scopeDigest !== current.scopeDigest || claim.planDigest !== current.planDigest
    || claim.policyRevision !== current.policyRevision || claim.recipeRevision !== current.recipeRevision
    || claim.operationId !== current.operationId || claim.operationRevision !== current.operationRevision
    || claim.audienceDigest !== current.audienceDigest
    || !sameStrings(claim.inputArtifactDigests, current.inputArtifactDigests)
    || !sameStrings(claim.requiredGateIds, current.requiredGateIds)) return unavailable("PINS_CHANGED");

  if (!input.currentChecks.authorizationCurrent || !input.currentChecks.accessCurrent
    || !input.currentChecks.operationCurrent || !input.currentChecks.policyCurrent) {
    return unavailable("AUTHORIZATION_UNAVAILABLE");
  }

  const requirements = new Map(input.gateRequirements.map((gate) => [gate.gateId, gate]));
  const receipts = new Map(input.receipts.map((receipt) => [receipt.body.gateId, receipt]));
  if (!sameStrings([...requirements.keys()].sort(), current.requiredGateIds)
    || !sameStrings([...receipts.keys()].sort(), current.requiredGateIds)) return unavailable("RECEIPT_SET_INVALID");

  const verifiedReceiptDigests: string[] = [];
  for (const gateId of current.requiredGateIds) {
    const requirement = requirements.get(gateId)!;
    const receipt = receipts.get(gateId)!;
    const body = receipt.body;
    if (!requirement.mandatory || requirement.applicability !== "applicable"
      || requirement.targetArtifactDigest !== claim.artifactDigest
      || body.targetArtifactDigest !== claim.artifactDigest
      || body.runId !== current.runId || body.laneId !== current.laneId || body.stageGeneration !== current.stageGeneration
      || body.subjectManifestDigest !== current.subjectManifestDigest || body.intakeDigest !== current.intakeDigest
      || body.scopeDigest !== current.scopeDigest || body.rubricDigest !== current.rubricDigest
      || body.gateRevision !== requirement.gateRevision || body.verifierRevision !== requirement.verifierRevision
      || body.independencePolicyRevision !== requirement.independencePolicyRevision
      || !sameStrings(body.obligationIds, requirement.obligationIds) || body.verdict !== "pass"
      || digestJson(body) !== receipt.digest) return unavailable("RECEIPT_INVALID");
    verifiedReceiptDigests.push(receipt.digest);
  }

  verifiedReceiptDigests.sort();
  if (!sameStrings(verifiedReceiptDigests, claim.receiptDigests)) return unavailable("RECEIPT_SET_INVALID");
  const body = {
    schemaVersion: 1 as const,
    status: "verified_within_evidence" as const,
    interpretation: "reuse_proof_projection_only" as const,
    inputDigest: digestJson(input),
    artifactDigest: claim.artifactDigest,
    nodeId: claim.nodeId,
    verifiedReceiptDigests,
    conditionEvidenceDigest: input.currentChecks.evidenceDigest,
  };
  const result = RepairReuseVerificationResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : unavailable("INPUT_INVALID");
}

/** Canonically bind the fields that define whether prior work is still reusable. */
export function digestRepairReusableArtifactLineageV1(value: unknown): string | null {
  const lineage = RepairReusableArtifactLineageBodyV1.safeParse(value);
  return lineage.success ? digestJson(lineage.data) : null;
}

export function verifyRepairReuseAssessmentV1(inputValue: unknown, resultValue: unknown): boolean {
  const parsed = RepairReuseVerificationResultV1.safeParse(resultValue);
  if (!parsed.success || parsed.data.status !== "verified_within_evidence") return false;
  const { digest, ...body } = parsed.data;
  if (digestJson(body) !== digest) return false;
  const replayed = verifyRepairReuseClaimV1(inputValue);
  return replayed.status === "verified_within_evidence" && replayed.digest === digest;
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function lineageBodyFromClaim(claim: {
  artifactDigest: string; nodeId: string; requiredGateIds: string[]; operationId: string; operationRevision: string;
  recipeRevision: string; inputArtifactDigests: string[]; audienceDigest: string; scopeDigest: string;
  planDigest: string; policyRevision: string;
}) {
  return {
    artifactDigest: claim.artifactDigest,
    nodeId: claim.nodeId,
    requiredGateIds: claim.requiredGateIds,
    operationId: claim.operationId,
    operationRevision: claim.operationRevision,
    recipeRevision: claim.recipeRevision,
    inputArtifactDigests: claim.inputArtifactDigests,
    audienceDigest: claim.audienceDigest,
    scopeDigest: claim.scopeDigest,
    planDigest: claim.planDigest,
    policyRevision: claim.policyRevision,
  };
}

function unavailable(reason: Extract<RepairReuseVerificationResult, { status: "unavailable" }> ["reason"]): RepairReuseVerificationResult {
  return { schemaVersion: 1, status: "unavailable", reason };
}
