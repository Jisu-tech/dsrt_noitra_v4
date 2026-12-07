import { digestJson } from "@noitra/admission";
import { EXECUTION_MAX_ATTEMPTS_V1, PlanCandidateV1 } from "@noitra/contracts/v1";
import {
  FutureInputPromptByteBoundV1,
  FutureInputTokenFitEvidenceV1,
  RouteCostEnvelopeV2,
  RouteTokenFitEvidenceV2,
} from "@noitra/contracts/v2";
import { verifyRouteCostEnvelopeV2, verifyRouteTokenFitBindingV2 } from "@noitra/execution";
import { z } from "zod";
import { RouteOptionV1, RouteSearchPolicyV1, validateRouteBudgetBucketsV1 } from "./route-search.js";
import { TokenCounterProfileV1 } from "./token-fit-calibration.js";
import type { RouteCandidateProjectionV1 } from "./route-candidate-projection.js";
import type { PreparedRouteCandidateRequestV2 } from "./route-candidate-request-v2.js";

const Resource = z.enum(["usd_micros", "provider_exposure_micros", "token", "request", "compute_ms"]);

export type CalibratedRouteRequestBindingV2 = {
  optionId: string;
  nodeId: string;
  routeRevision: string;
  adapterRevision: string;
  deploymentRevisionId: string;
  profileDigest: string;
  tokenizerRevision: string;
  routeBindingDigest: string;
} & ({ requestPayloadDigest: string } | { futureInputBoundDigest: string });

export type BuildCalibratedRouteOptionV2Result =
  | { ok: false; reason: "INPUT_INVALID" | "CANDIDATE_NOT_ELIGIBLE" | "REQUEST_EVIDENCE_MISMATCH"
      | "FIT_EVIDENCE_MISMATCH" | "COST_ENVELOPE_MISMATCH" | "AUTHORIZATION_EXPIRED"
      | "QUALIFICATION_UNAVAILABLE" | "BUDGET_BUCKET_UNAVAILABLE" | "RESOURCE_UNSUPPORTED" }
  | { ok: true; option: z.infer<typeof RouteOptionV1>; requestBinding: CalibratedRouteRequestBindingV2;
      fitEvidence: z.infer<typeof RouteTokenFitEvidenceV2> | z.infer<typeof FutureInputTokenFitEvidenceV1>;
      costEnvelope: z.infer<typeof RouteCostEnvelopeV2> };

export function deriveCalibratedRouteOptionIdV2(candidate: RouteCandidateProjectionV1): string | null {
  const auth = candidate.authorization.length === 1 ? candidate.authorization[0] : null;
  if (!auth || !candidate.effectiveRouteBindingDigest) return null;
  return `route.${digestJson({ schemaVersion: 1, nodeId: candidate.nodeId,
    deploymentRevisionId: candidate.deploymentRevisionId, routeRevision: candidate.routeRevision,
    authorizationKind: auth.kind, authorizationRef: auth.reference, authorizationEpoch: auth.epoch,
    routeBindingDigest: candidate.effectiveRouteBindingDigest }).slice(0, 48)}`;
}

/**
 * Construct a searchable model option from either an exact local request or a sealed
 * future-input bound. Future-input options are planning evidence only; dispatch still
 * needs an exact request and independent parity checks.
 */
export function buildCalibratedRouteOptionV2(input: {
  candidate: RouteCandidateProjectionV1;
  plan: unknown;
  request?: PreparedRouteCandidateRequestV2 | null;
  futureInputBound?: unknown;
  tokenCounterProfile?: unknown;
  fitEvidence: unknown;
  costEnvelope: unknown;
  policy: unknown;
  budgetBuckets: unknown;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
}): BuildCalibratedRouteOptionV2Result {
  const planResult = PlanCandidateV1.safeParse(input.plan);
  const policy = RouteSearchPolicyV1.safeParse(input.policy);
  const buckets = validateRouteBudgetBucketsV1(input.budgetBuckets);
  if (!planResult.success || !policy.success || !buckets || policy.data.maxTariffAgeMs === undefined
    || !z.iso.datetime().safeParse(input.evaluatedAtUtc).success
    || !z.iso.datetime().safeParse(input.dispatchDeadlineUtc).success
    || Date.parse(input.dispatchDeadlineUtc) < Date.parse(input.evaluatedAtUtc)) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const candidate = input.candidate;
  const node = planResult.data.body.nodes.find((item) => item.id === candidate.nodeId);
  const auth = candidate.authorization.length === 1 ? candidate.authorization[0] : null;
  const binding = candidate.effectiveRouteBinding;
  if (candidate.status !== "source_candidate" || !node || node.kind !== "generate" || !auth || !binding
    || candidate.adapterRevision === null || candidate.operation !== "model.generate"
    || candidate.effectiveRouteBindingDigest !== digestJson(binding)
    || binding.deploymentRevisionId !== candidate.deploymentRevisionId
    || binding.endpointConfigId !== candidate.endpointConfigId
    || binding.configDigest.length !== 64
    || binding.payerRef !== auth.payerRef
    || binding.dataPolicyDigest.length !== 64
    || auth.allowedDataClasses.length === 0
    || node.limits.maxAttempts < 1 || node.limits.maxDispatches < 1
    || node.limits.maxDispatches > 100 || node.limits.maxWallMs < 1) {
    return { ok: false, reason: "CANDIDATE_NOT_ELIGIBLE" };
  }
  const optionId = deriveCalibratedRouteOptionIdV2(candidate);
  if (!optionId) return { ok: false, reason: "CANDIDATE_NOT_ELIGIBLE" };
  const fit = RouteTokenFitEvidenceV2.safeParse(input.fitEvidence);
  const futureFit = FutureInputTokenFitEvidenceV1.safeParse(input.fitEvidence);
  let fitEvidence: z.infer<typeof RouteTokenFitEvidenceV2> | z.infer<typeof FutureInputTokenFitEvidenceV1>;
  let requestBinding: CalibratedRouteRequestBindingV2;
  let inputTokenUpper: number;
  let outputTokenUpper: number;
  if (input.request) {
    if (input.request.candidate.nodeId !== candidate.nodeId
      || input.request.candidate.deploymentRevisionId !== candidate.deploymentRevisionId
      || input.request.candidate.routeRevision !== candidate.routeRevision
      || input.request.candidate.adapterRevision !== candidate.adapterRevision
      || input.request.candidate.effectiveRouteBindingDigest !== candidate.effectiveRouteBindingDigest
      || input.request.requestPayloadByteLength !== input.request.requestPayloadBytes.byteLength
      || input.request.requestPayloadDigest !== input.request.localEstimate.requestPayloadDigest
      || input.request.tokenCounterProfileDigest !== digestJson(input.request.tokenCounterProfile)
      || !fit.success
      || !verifyRouteTokenFitBindingV2(fit.data, {
        planDigest: planResult.data.digest,
        nodeId: candidate.nodeId,
        routeRevision: candidate.routeRevision,
        adapterRevision: candidate.adapterRevision,
        deploymentRevisionId: candidate.deploymentRevisionId,
        requestPayloadDigest: input.request.requestPayloadDigest,
        profileDigest: input.request.tokenCounterProfileDigest,
        tokenizerRevision: input.request.tokenCounterProfile.tokenizerRevision,
        inputTokenUpper: fit.success ? fit.data.inputTokenUpper : 0,
        outputTokenUpper: input.request.reservedOutputTokens,
        contextTokenLimit: candidate.contextWindowTokens,
        maxOutputTokens: candidate.maxOutputTokens,
      }, input.evaluatedAtUtc, input.dispatchDeadlineUtc).ok) {
      return { ok: false, reason: "REQUEST_EVIDENCE_MISMATCH" };
    }
    fitEvidence = fit.data;
    inputTokenUpper = fit.data.inputTokenUpper;
    outputTokenUpper = fit.data.outputTokenUpper;
    requestBinding = {
      optionId, nodeId: candidate.nodeId, routeRevision: candidate.routeRevision,
      adapterRevision: candidate.adapterRevision, deploymentRevisionId: candidate.deploymentRevisionId,
      requestPayloadDigest: input.request.requestPayloadDigest,
      profileDigest: input.request.tokenCounterProfileDigest,
      tokenizerRevision: input.request.tokenCounterProfile.tokenizerRevision,
      routeBindingDigest: candidate.effectiveRouteBindingDigest!,
    };
  } else {
    const bound = FutureInputPromptByteBoundV1.safeParse(input.futureInputBound);
    const profile = TokenCounterProfileV1.safeParse(input.tokenCounterProfile);
    if (!futureFit.success || !bound.success || !profile.success) {
      return { ok: false, reason: "FIT_EVIDENCE_MISMATCH" };
    }
    const { digest: boundDigest, ...boundBody } = bound.data;
    const fitData = futureFit.data;
    const expectedApiSurface = candidate.adapterRevision === "noitra.openai.chat-completions-sse.v1"
      ? "openai_chat_completions_sse_v1"
      : candidate.adapterRevision === "noitra.fireworks.chat-completions-sse.v1"
        ? "fireworks_chat_completions_sse_v1"
        : candidate.adapterRevision === "noitra.anthropic.messages-sse.v1"
          ? "anthropic_messages_sse_v1"
          : candidate.adapterRevision === "noitra.xai.responses-sse.v1"
            ? "xai_responses_sse_v1"
            : candidate.adapterRevision === "noitra.cohere.chat-v2-sse.v1" ? "cohere_chat_v2_sse_v1"
              : candidate.adapterRevision === "noitra.mistral.chat-completions-sse.v1" ? "mistral_chat_completions_sse_v1"
                : candidate.adapterRevision === "noitra.openrouter.chat-completions-sse.v1" ? "openrouter_chat_completions_sse_v1" : null;
    const expectedEdges = node.inputs.filter((item) => item.kind === "edge")
      .map((item) => `${item.producerId}\0${item.port}`).sort();
    const boundEdges = bound.data.outputs.map((item) => `${item.producerNodeId}\0${item.port}`);
    const { digest: futureFitDigest, ...futureFitBody } = fitData;
    if (expectedEdges.length === 0 || JSON.stringify(expectedEdges) !== JSON.stringify(boundEdges)
      || digestJson(boundBody) !== boundDigest || boundDigest !== candidate.futureInputBoundDigest
      || digestJson(futureFitBody) !== futureFitDigest
      || bound.data.candidateDigest !== planResult.data.digest || bound.data.nodeId !== candidate.nodeId
      || fitData.futureInputBoundDigest !== boundDigest || fitData.profileDigest !== digestJson(profile.data)
      || fitData.requestedModelId !== candidate.modelRequestId
      || profile.data.providerId !== candidate.providerId || expectedApiSurface === null
      || fitData.apiSurface !== expectedApiSurface
      || profile.data.requestedModelId !== candidate.modelRequestId
      || profile.data.modelRevision !== candidate.deploymentRevisionId
      || profile.data.routeRevision !== candidate.routeRevision
      || profile.data.adapterRevision !== candidate.adapterRevision
      || profile.data.apiSurface !== fitData.apiSurface
      || profile.data.serializerRevision !== fitData.serializerRevision
      || profile.data.tokenizerRevision !== fitData.tokenizerRevision
      || profile.data.modalityProfileDigest !== fitData.modalityProfileDigest
      || bound.data.providerRequestSerializerRevision !== fitData.serializerRevision
      || fitData.deploymentRevisionId !== candidate.deploymentRevisionId
      || fitData.routeRevision !== candidate.routeRevision
      || fitData.adapterRevision !== candidate.adapterRevision
      || fitData.contextWindowTokens !== candidate.contextWindowTokens
      || fitData.maxOutputTokens !== candidate.maxOutputTokens
      || fitData.reservedOutputTokens > node.limits.maxOutputTokens
      || Date.parse(input.evaluatedAtUtc) < Date.parse(fitData.measuredAtUtc)
      || Date.parse(input.evaluatedAtUtc) >= Date.parse(fitData.validUntilUtc)
      || Date.parse(input.dispatchDeadlineUtc) >= Date.parse(fitData.validUntilUtc)) {
      return { ok: false, reason: "FIT_EVIDENCE_MISMATCH" };
    }
    fitEvidence = fitData;
    inputTokenUpper = fitData.inputTokenUpperBound;
    outputTokenUpper = fitData.reservedOutputTokens;
    requestBinding = {
      optionId, nodeId: candidate.nodeId, routeRevision: candidate.routeRevision,
      adapterRevision: candidate.adapterRevision, deploymentRevisionId: candidate.deploymentRevisionId,
      futureInputBoundDigest: boundDigest, profileDigest: fitData.profileDigest,
      tokenizerRevision: fitData.tokenizerRevision, routeBindingDigest: candidate.effectiveRouteBindingDigest!,
    };
  }
  if (inputTokenUpper + outputTokenUpper > candidate.contextWindowTokens
    || outputTokenUpper > candidate.maxOutputTokens) {
    return { ok: false, reason: "FIT_EVIDENCE_MISMATCH" };
  }
  const cost = verifyRouteCostEnvelopeV2(input.costEnvelope);
  if (!cost || cost.optionId !== optionId || cost.planDigest !== planResult.data.digest
    || cost.nodeId !== candidate.nodeId || cost.mode !== planResult.data.body.mode
    || cost.lane !== planResult.data.body.lane || cost.deploymentRevisionId !== candidate.deploymentRevisionId
    || cost.routeRevision !== candidate.routeRevision || cost.adapterRevision !== candidate.adapterRevision
    || cost.routeBindingDigest !== candidate.effectiveRouteBindingDigest
    || cost.maxTariffAgeMs !== policy.data.maxTariffAgeMs
    || cost.tariffRevisionId !== binding.tariffRevisionId || cost.tokenFitEvidenceDigest !== fitEvidence.digest
    || cost.attemptMax > Math.min(node.limits.maxAttempts, EXECUTION_MAX_ATTEMPTS_V1)
    || cost.dispatchesPerAttempt > node.limits.maxDispatches
    || cost.dispatchesPerAttempt < 1
    || Date.parse(cost.evaluatedAtUtc) > Date.parse(input.evaluatedAtUtc)
    || Date.parse(cost.dispatchMustFinishByUtc) < Date.parse(input.dispatchDeadlineUtc)
    || Date.parse(input.dispatchDeadlineUtc) >= Date.parse(cost.validUntilUtc)) {
    return { ok: false, reason: "COST_ENVELOPE_MISMATCH" };
  }
  if (Date.parse(auth.validUntilUtc) <= Date.parse(input.dispatchDeadlineUtc)) {
    return { ok: false, reason: "AUTHORIZATION_EXPIRED" };
  }
  const qualification = candidate.qualifications
    .filter((item) => item.routeRevision === candidate.routeRevision
      && item.deploymentRevision === candidate.deploymentRevisionId
      && item.recipeRevision === planResult.data.body.recipeRevision
      && policy.data.approvedVerifierRevisions.includes(item.verifierRevision)
      && item.sampleCount >= policy.data.minimumSampleCount
      && item.confidencePpm >= policy.data.minimumConfidencePpm
      && item.lowerBoundVerifiedPassPpm >= policy.data.minimumVerifiedPassPpm
      && item.revocationEpoch === policy.data.currentRevocationEpoch
      && Date.parse(item.evaluatedAtUtc) <= Date.parse(input.evaluatedAtUtc)
      && Date.parse(item.validUntilUtc) > Date.parse(input.dispatchDeadlineUtc))
    .sort((left, right) => right.lowerBoundVerifiedPassPpm - left.lowerBoundVerifiedPassPpm
      || right.confidencePpm - left.confidencePpm || right.sampleCount - left.sampleCount
      || (left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0))[0];
  if (!qualification) return { ok: false, reason: "QUALIFICATION_UNAVAILABLE" };

  const resourceUpper = new Map<string, bigint>();
  const exposureResource = auth.kind === "byok_entitlement" ? "provider_exposure_micros" : "usd_micros";
  resourceUpper.set(exposureResource, BigInt(cost.upperBoundUsdMicros));
  for (const item of cost.usageBoundsPerDispatch) {
    const resource = item.unit === "token" ? "token" : item.unit === "request" ? "request"
      : item.unit === "millisecond" || item.unit === "accelerator_millisecond" ? "compute_ms" : null;
    if (resource === null && BigInt(item.unitsPerDispatchUpper) > 0n) return { ok: false, reason: "RESOURCE_UNSUPPORTED" };
    if (resource !== null) resourceUpper.set(resource,
      (resourceUpper.get(resource) ?? 0n) + BigInt(item.unitsPerDispatchUpper) * BigInt(cost.maximumChargedDispatches));
  }
  const evidenceByResource = new Map<string, Set<string>>();
  for (const item of cost.usageEvidence) {
    const resource = item.unit === "token" ? "token" : item.unit === "request" ? "request"
      : item.unit === "millisecond" || item.unit === "accelerator_millisecond" ? "compute_ms" : null;
    if (resource !== null) {
      const ids = evidenceByResource.get(resource) ?? new Set<string>();
      item.evidenceObservationIds.forEach((id) => ids.add(id));
      evidenceByResource.set(resource, ids);
    }
  }
  evidenceByResource.set(exposureResource, new Set([cost.digest]));

  const costLines: z.infer<typeof RouteOptionV1>["costLines"] = [];
  for (const resourceText of ["usd_micros", "provider_exposure_micros", "token", "request", "compute_ms"] as const) {
    const upper = resourceUpper.get(resourceText) ?? 0n;
    if (upper === 0n) continue;
    if (upper.toString().length > 24) return { ok: false, reason: "RESOURCE_UNSUPPORTED" };
    const resource = Resource.safeParse(resourceText);
    const matches = buckets.filter((bucket) => bucket.accountRef === auth.payerRef
      && bucket.resource === resourceText && BigInt(bucket.available) >= upper);
    if (!resource.success || matches.length !== 1) return { ok: false, reason: "BUDGET_BUCKET_UNAVAILABLE" };
    costLines.push({ accountRef: matches[0]!.accountRef, resource: resource.data,
      windowRef: matches[0]!.windowRef, upper: upper.toString(), evidenceIds: [cost.digest] });
  }
  if (costLines.length === 0) return { ok: false, reason: "BUDGET_BUCKET_UNAVAILABLE" };
  costLines.sort((left, right) => {
    const a = `${left.accountRef}\u0000${left.resource}\u0000${left.windowRef}`;
    const b = `${right.accountRef}\u0000${right.resource}\u0000${right.windowRef}`;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const dataClasses = [...auth.allowedDataClasses].sort();
  const option = RouteOptionV1.safeParse({
    optionId, nodeId: candidate.nodeId, adapterRevision: candidate.adapterRevision,
    routeRevision: candidate.routeRevision, deploymentRevision: candidate.deploymentRevisionId,
    capabilityRevision: candidate.capabilityRevisionId, grantRef: auth.reference,
    credentialSourceKind: auth.kind, routeControlEpoch: candidate.routeControlEpoch,
    localControlEpoch: null, credentialEpoch: auth.kind === "managed_pool_grant" ? auth.epoch : auth.epoch,
    dataPolicyDigest: binding.dataPolicyDigest, allowedDataClasses: dataClasses,
    operation: candidate.operation, tariffRevision: binding.tariffRevisionId,
    costModelRevision: cost.costModelRevision, comparisonGroup: candidate.nodeId,
    executionKind: "model", mode: planResult.data.body.mode, lane: planResult.data.body.lane,
    published: true, notRevoked: true, grantCurrent: true, entitlementCurrent: true,
    destinationAllowed: true, capabilitiesVerified: true,
    requiredCapabilityIds: node.capabilityRequirementIds,
    satisfiedCapabilityIds: node.capabilityRequirementIds,
    inputTokenUpper, outputTokenUpper,
    contextTokenLimit: candidate.contextWindowTokens, maxOutputTokens: candidate.maxOutputTokens,
    attemptMax: cost.attemptMax, dispatchesPerAttempt: cost.dispatchesPerAttempt,
    p95WallMs: null, maxWallMsPerAttempt: node.limits.maxWallMs,
    upperBoundUsdMicros: cost.upperBoundUsdMicros, expectedCostUsdMicros: null,
    localProof: null, costLines, qualification, independentVerifier: false,
  });
  if (!option.success) return { ok: false, reason: "CANDIDATE_NOT_ELIGIBLE" };
  return {
    ok: true,
    option: option.data,
    requestBinding,
    fitEvidence,
    costEnvelope: cost,
  };
}
