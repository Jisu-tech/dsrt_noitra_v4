import {
  verifyExecutionTokenFitBindingV2,
  sealRouteTokenFitEvidenceV2,
  verifyTokenCounterProfileV2,
} from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

export type DerivedRouteTokenFitV2Result =
  | { ok: false; reason: "INPUT_INVALID" | "EXECUTION_FIT_INVALID" | "ROUTE_TOKEN_FIT_INVALID" }
  | { ok: true; evidence: NonNullable<ReturnType<typeof sealRouteTokenFitEvidenceV2>> };

/** Project a send-authorized execution fit proof into a node/route-bound receipt. */
export function deriveRouteTokenFitEvidenceV2(input: {
  requestProof: unknown;
  executionTokenFitEvidence: unknown;
  tokenCounterProfile: unknown;
  planDigest: string;
  nodeId: string;
  routeRevision: string;
  adapterRevision: string;
  deploymentRevisionId: string;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
}): DerivedRouteTokenFitV2Result {
  if (!Digest.safeParse(input.planDigest).success || !Identifier.safeParse(input.nodeId).success
    || !Identifier.safeParse(input.routeRevision).success || !Identifier.safeParse(input.adapterRevision).success
    || !z.uuid().safeParse(input.deploymentRevisionId).success || !z.iso.datetime().safeParse(input.evaluatedAtUtc).success
    || !z.iso.datetime().safeParse(input.dispatchDeadlineUtc).success
    || Date.parse(input.dispatchDeadlineUtc) < Date.parse(input.evaluatedAtUtc)) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const binding = verifyExecutionTokenFitBindingV2(
    input.requestProof, input.executionTokenFitEvidence, input.evaluatedAtUtc,
  );
  if (!binding.ok) return { ok: false, reason: "EXECUTION_FIT_INVALID" };
  const { proof, evidence } = binding;
  const profile = verifyTokenCounterProfileV2(input.tokenCounterProfile, evidence.profileDigest);
  if (!profile || profile.routeRevision !== input.routeRevision || profile.adapterRevision !== input.adapterRevision
    || profile.modelRevision !== input.deploymentRevisionId) {
    return { ok: false, reason: "EXECUTION_FIT_INVALID" };
  }
  if (proof.nodeId !== input.nodeId || proof.routeRevision !== input.routeRevision
    || proof.adapterRevision !== input.adapterRevision || proof.deploymentRevisionId !== input.deploymentRevisionId
    || Date.parse(input.dispatchDeadlineUtc) >= Date.parse(evidence.validUntilUtc)
    || Date.parse(input.dispatchDeadlineUtc) >= Date.parse(proof.deadlineUtc)) {
    return { ok: false, reason: "EXECUTION_FIT_INVALID" };
  }

  const routeEvidence = sealRouteTokenFitEvidenceV2({
    schemaVersion: 2,
    assurance: "empirical_margin_not_guarantee",
    planDigest: input.planDigest,
    nodeId: input.nodeId,
    routeRevision: input.routeRevision,
    adapterRevision: input.adapterRevision,
    deploymentRevisionId: input.deploymentRevisionId,
    requestPayloadDigest: proof.requestPayloadDigest,
    profileDigest: evidence.profileDigest,
    tokenizerRevision: profile.tokenizerRevision,
    policyDigest: evidence.policyDigest,
    calibrationDigest: evidence.calibrationDigest,
    modalityProfileDigest: evidence.modalityProfileDigest,
    modalityKinds: evidence.modalityKinds,
    localInputTokenEstimate: evidence.localInputTokenEstimate,
    maximumObservedPositiveErrorTokens: evidence.maximumObservedPositiveErrorTokens,
    maximumObservedPositiveErrorPpm: evidence.maximumObservedPositiveErrorPpm,
    appliedSafetyMarginTokens: evidence.appliedSafetyMarginTokens,
    inputTokenUpper: evidence.inputTokenUpperBound,
    maxInputTokens: evidence.maxInputTokens,
    outputTokenUpper: proof.reservedOutputTokens,
    reservedOutputTokens: proof.reservedOutputTokens,
    contextTokenLimit: proof.contextWindowTokens,
    maxOutputTokens: proof.maxOutputTokens,
    sampleCount: evidence.sampleCount,
    contributingObservationIds: evidence.contributingObservationIds,
    newestObservationAtUtc: evidence.newestObservationAtUtc,
    measuredAtUtc: evidence.measuredAtUtc,
    validUntilUtc: evidence.validUntilUtc,
  });
  return routeEvidence ? { ok: true, evidence: routeEvidence } : { ok: false, reason: "ROUTE_TOKEN_FIT_INVALID" };
}
