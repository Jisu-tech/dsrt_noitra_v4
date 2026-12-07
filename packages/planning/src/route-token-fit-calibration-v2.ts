import { digestJson } from "@noitra/admission";
import { RouteTokenFitEvidenceV2, RouteTokenFitEvidenceV2Body } from "@noitra/contracts/v2";
import {
  ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1,
  FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  XAI_RESPONSES_ADAPTER_REVISION_V1,
  COHERE_CHAT_V2_ADAPTER_REVISION_V1,
  MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
} from "@noitra/contracts/v1";
import {
  PROVIDER_REQUEST_SERIALIZER_REVISION_V1,
  sealRouteTokenFitEvidenceV2,
  verifyRouteTokenFitBindingV2,
} from "@noitra/execution";
import { z } from "zod";
import {
  ProviderTokenUsageObservationV1,
  TokenCounterProfileV1,
  TokenFitCalibrationPolicyV1,
  deriveCalibratedTokenFitV1,
} from "./token-fit-calibration.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);

/** Derive the same empirical receipt used by execution, directly in route scope. */
export function deriveRouteTokenFitEvidenceFromCalibrationV2(input: {
  profile: unknown;
  policy: unknown;
  observations: unknown;
  estimate: unknown;
  route: {
    planDigest: string;
    nodeId: string;
    routeRevision: string;
    adapterRevision: string;
    deploymentRevisionId: string;
    outputTokenUpper: number;
    contextTokenLimit: number;
    maxOutputTokens: number;
  };
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
}): { ok: true; evidence: z.infer<typeof RouteTokenFitEvidenceV2> }
  | { ok: false; reason: "INPUT_INVALID" | "PROFILE_MISMATCH" | "CALIBRATION_UNAVAILABLE"
      | "CONTEXT_LIMIT_UNCERTAIN" | "CALIBRATION_INVALID" | "RECEIPT_INVALID" } {
  const profile = TokenCounterProfileV1.safeParse(input.profile);
  const policy = TokenFitCalibrationPolicyV1.safeParse(input.policy);
  const observations = z.array(ProviderTokenUsageObservationV1).max(20_000).safeParse(input.observations);
  const estimate = z.strictObject({
    schemaVersion: z.literal(1),
    assurance: z.literal("local_estimate_requires_calibration"),
    apiSurface: z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1", "groq_chat_completions_json_v1"]),
    requestedModelId: z.string().min(1).max(512),
    serializerRevision: z.string().min(1).max(128),
    tokenizerRevision: z.string().min(1).max(128),
    tokenizerMode: z.enum(["model_mapped_tiktoken", "cross_provider_proxy_tiktoken"]),
    modalities: z.tuple([z.literal("text")]),
    inputTokenEstimate: z.number().int().min(0).max(2_147_483_647),
    requestPayloadDigest: Digest,
  }).safeParse(input.estimate);
  const route = input.route;
  if (!Digest.safeParse(route.planDigest).success || !Digest.safeParse(estimate.success ? estimate.data.requestPayloadDigest : "").success
    || !z.uuid().safeParse(route.deploymentRevisionId).success
    || !z.iso.datetime().safeParse(input.evaluatedAtUtc).success
    || !z.iso.datetime().safeParse(input.dispatchDeadlineUtc).success
    || !Number.isSafeInteger(route.outputTokenUpper) || route.outputTokenUpper < 1
    || !Number.isSafeInteger(route.contextTokenLimit) || route.contextTokenLimit < 1
    || !Number.isSafeInteger(route.maxOutputTokens) || route.maxOutputTokens < 1
    || Date.parse(input.dispatchDeadlineUtc) < Date.parse(input.evaluatedAtUtc)) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  if (!profile.success || !policy.success || !observations.success || !estimate.success) {
    return { ok: false, reason: "CALIBRATION_INVALID" };
  }
  if (profile.data.modelRevision !== route.deploymentRevisionId
    || profile.data.routeRevision !== route.routeRevision || profile.data.adapterRevision !== route.adapterRevision
    || profile.data.apiSurface !== estimate.data.apiSurface || profile.data.requestedModelId !== estimate.data.requestedModelId
    || profile.data.serializerRevision !== estimate.data.serializerRevision
    || profile.data.tokenizerRevision !== estimate.data.tokenizerRevision
    || profile.data.modalityKinds.join("\u0000") !== estimate.data.modalities.join("\u0000")
    || profile.data.serializerRevision !== PROVIDER_REQUEST_SERIALIZER_REVISION_V1
    || (profile.data.apiSurface === "openai_chat_completions_sse_v1"
      && (profile.data.adapterRevision !== OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
))
    || (profile.data.apiSurface === "fireworks_chat_completions_sse_v1"
      && (profile.data.adapterRevision !== FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
        || estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"))
    || (profile.data.apiSurface === "anthropic_messages_sse_v1"
      && (profile.data.adapterRevision !== ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1
        || estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"))
    || (profile.data.apiSurface === "xai_responses_sse_v1"
      && (profile.data.adapterRevision !== XAI_RESPONSES_ADAPTER_REVISION_V1
        || estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"))
    || (profile.data.apiSurface === "cohere_chat_v2_sse_v1"
      && (profile.data.adapterRevision !== COHERE_CHAT_V2_ADAPTER_REVISION_V1
        || estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"))
    || (profile.data.apiSurface === "mistral_chat_completions_sse_v1"
      && (profile.data.adapterRevision !== MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
        || estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"))
    || (profile.data.apiSurface === "openrouter_chat_completions_sse_v1"
      && (profile.data.adapterRevision !== OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1
        || estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"))) {
    return { ok: false, reason: "PROFILE_MISMATCH" };
  }
  const profileDigest = digestJson(profile.data);
  const fit = deriveCalibratedTokenFitV1({
    profile: profile.data,
    policy: policy.data,
    observations: observations.data,
    expectedProfileDigest: profileDigest,
    localInputTokenEstimate: estimate.data.inputTokenEstimate,
    reservedOutputTokens: route.outputTokenUpper,
    contextTokenLimit: route.contextTokenLimit,
    maxOutputTokens: route.maxOutputTokens,
    evaluatedAtUtc: input.evaluatedAtUtc,
  });
  if (!fit.ok) {
    if (fit.reason === "CONTEXT_LIMIT_UNCERTAIN") return { ok: false, reason: "CONTEXT_LIMIT_UNCERTAIN" };
    return { ok: false, reason: fit.reason === "OBSERVATIONS_INVALID" || fit.reason === "PROFILE_INVALID"
      || fit.reason === "POLICY_INVALID" ? "CALIBRATION_INVALID" : "CALIBRATION_UNAVAILABLE" };
  }

  const evaluatedAt = Date.parse(input.evaluatedAtUtc);
  const matched = observations.data.filter((sample) => sample.profileDigest === profileDigest
    && sample.modalityProfileDigest === profile.data.modalityProfileDigest
    && Date.parse(sample.observedAtUtc) <= evaluatedAt
    && evaluatedAt - Date.parse(sample.observedAtUtc) <= policy.data.maximumObservationAgeMs);
  const observationIds = matched.map((sample) => sample.observationId).sort();
  if (observationIds.length !== fit.evidence.sampleCount) return { ok: false, reason: "CALIBRATION_INVALID" };
  const evidenceBody = RouteTokenFitEvidenceV2Body.safeParse({
    schemaVersion: 2,
    assurance: "empirical_margin_not_guarantee",
    planDigest: route.planDigest,
    nodeId: route.nodeId,
    routeRevision: route.routeRevision,
    adapterRevision: route.adapterRevision,
    deploymentRevisionId: route.deploymentRevisionId,
    requestPayloadDigest: estimate.data.requestPayloadDigest,
    profileDigest,
    tokenizerRevision: profile.data.tokenizerRevision,
    policyDigest: policy.data.digest,
    calibrationDigest: fit.evidence.calibrationDigest,
    modalityProfileDigest: profile.data.modalityProfileDigest,
    modalityKinds: profile.data.modalityKinds,
    localInputTokenEstimate: fit.evidence.localInputTokenEstimate,
    maximumObservedPositiveErrorTokens: fit.evidence.maximumObservedPositiveErrorTokens,
    maximumObservedPositiveErrorPpm: fit.evidence.maximumObservedPositiveErrorPpm,
    appliedSafetyMarginTokens: fit.evidence.appliedSafetyMarginTokens,
    inputTokenUpper: fit.evidence.inputTokenUpper,
    maxInputTokens: route.contextTokenLimit - route.outputTokenUpper,
    outputTokenUpper: fit.evidence.reservedOutputTokens,
    reservedOutputTokens: fit.evidence.reservedOutputTokens,
    contextTokenLimit: fit.evidence.contextTokenLimit,
    maxOutputTokens: fit.evidence.maxOutputTokens,
    sampleCount: fit.evidence.sampleCount,
    contributingObservationIds: observationIds,
    newestObservationAtUtc: fit.evidence.newestObservationAtUtc,
    measuredAtUtc: input.evaluatedAtUtc,
    validUntilUtc: fit.evidence.validUntilUtc,
  });
  const evidence = evidenceBody.success ? sealRouteTokenFitEvidenceV2(evidenceBody.data) : null;
  if (!evidence || !RouteTokenFitEvidenceV2.safeParse(evidence).success
    || !verifyRouteTokenFitBindingV2(evidence, {
      planDigest: route.planDigest,
      nodeId: route.nodeId,
      routeRevision: route.routeRevision,
      adapterRevision: route.adapterRevision,
      deploymentRevisionId: route.deploymentRevisionId,
      requestPayloadDigest: estimate.data.requestPayloadDigest,
      profileDigest,
      tokenizerRevision: profile.data.tokenizerRevision,
      inputTokenUpper: fit.evidence.inputTokenUpper,
      outputTokenUpper: route.outputTokenUpper,
      contextTokenLimit: route.contextTokenLimit,
      maxOutputTokens: route.maxOutputTokens,
    }, input.evaluatedAtUtc, input.dispatchDeadlineUtc).ok) {
    return { ok: false, reason: "RECEIPT_INVALID" };
  }
  return { ok: true, evidence };
}
