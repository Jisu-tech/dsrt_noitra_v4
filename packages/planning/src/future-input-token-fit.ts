import { digestJson } from "@noitra/admission";
import {
  FutureInputPromptByteBoundV1,
  FutureInputTokenFitEvidenceV1,
  FutureInputTokenFitEvidenceV1Body,
} from "@noitra/contracts/v2";
import { deriveCalibratedTokenFitV1, ProviderTokenUsageObservationV1,
  TokenCounterProfileV1, TokenFitCalibrationPolicyV1 } from "./token-fit-calibration.js";
import { PROVIDER_REQUEST_SERIALIZER_REVISION_V1 } from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Use a sealed provider-request byte ceiling as the local tokenizer ceiling for
 * whole-plan routing before predecessor text exists. A byte-BPE tokenizer cannot
 * emit more ordinary text tokens than input bytes; provider framing uncertainty
 * remains covered only by the profile's observed empirical margin. This is an
 * empirical planning receipt, never a guarantee or send permit.
 */
export function deriveFutureInputTokenFitEvidenceV1(input: {
  futureInputBound: unknown;
  profile: unknown;
  policy: unknown;
  observations: unknown;
  route: {
    apiSurface: "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1";
    requestedModelId: string;
    deploymentRevisionId: string;
    routeRevision: string;
    adapterRevision: string;
    reservedOutputTokens: number;
    maxOutputTokens: number;
    contextWindowTokens: number;
  };
  evaluatedAtUtc: string;
}):
  | { ok: true; evidence: z.infer<typeof FutureInputTokenFitEvidenceV1> }
  | { ok: false; reason: "INPUT_INVALID" | "PROFILE_MISMATCH" | "CALIBRATION_UNAVAILABLE" | "RECEIPT_INVALID" } {
  const bound = FutureInputPromptByteBoundV1.safeParse(input.futureInputBound);
  const profile = TokenCounterProfileV1.safeParse(input.profile);
  const policy = TokenFitCalibrationPolicyV1.safeParse(input.policy);
  const observations = z.array(ProviderTokenUsageObservationV1).max(20_000).safeParse(input.observations);
  const route = input.route;
  if (!bound.success || !profile.success || !policy.success || !observations.success
    || !z.iso.datetime().safeParse(input.evaluatedAtUtc).success
    || !z.uuid().safeParse(route.deploymentRevisionId).success
    || !z.string().min(1).max(128).safeParse(route.routeRevision).success
    || !z.string().min(1).max(128).safeParse(route.adapterRevision).success
    || !z.string().min(1).max(512).safeParse(route.requestedModelId).success
    || !Number.isSafeInteger(route.reservedOutputTokens) || route.reservedOutputTokens < 1
    || !Number.isSafeInteger(route.maxOutputTokens) || route.maxOutputTokens < route.reservedOutputTokens
    || !Number.isSafeInteger(route.contextWindowTokens) || route.contextWindowTokens < 1
    || Date.parse(policy.data.validUntilUtc) <= Date.parse(input.evaluatedAtUtc)) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const { digest: boundDigest, ...boundBody } = bound.data;
  if (digestJson(boundBody) !== boundDigest) return { ok: false, reason: "INPUT_INVALID" };
  const profileDigest = digestJson(profile.data);
  const expectedAdapter = route.apiSurface === "openai_chat_completions_sse_v1"
    ? "noitra.openai.chat-completions-sse.v1"
    : route.apiSurface === "fireworks_chat_completions_sse_v1"
      ? "noitra.fireworks.chat-completions-sse.v1"
      : route.apiSurface === "anthropic_messages_sse_v1" ? "noitra.anthropic.messages-sse.v1"
        : route.apiSurface === "mistral_chat_completions_sse_v1" ? "noitra.mistral.chat-completions-sse.v1"
          : route.apiSurface === "openrouter_chat_completions_sse_v1" ? "noitra.openrouter.chat-completions-sse.v1"
          : route.apiSurface === "cohere_chat_v2_sse_v1" ? "noitra.cohere.chat-v2-sse.v1" : "noitra.xai.responses-sse.v1";
  if (profile.data.apiSurface !== route.apiSurface || profile.data.requestedModelId !== route.requestedModelId
    || profile.data.modelRevision !== route.deploymentRevisionId || profile.data.routeRevision !== route.routeRevision
    || profile.data.adapterRevision !== route.adapterRevision || route.adapterRevision !== expectedAdapter
    || profile.data.serializerRevision !== PROVIDER_REQUEST_SERIALIZER_REVISION_V1
    || profile.data.modalityKinds.length !== 1 || profile.data.modalityKinds[0] !== "text"
    || digestJson({ schemaVersion: 1, modalityKinds: ["text"] }) !== profile.data.modalityProfileDigest
    || bound.data.providerRequestSerializerRevision !== profile.data.serializerRevision) {
    return { ok: false, reason: "PROFILE_MISMATCH" };
  }

  const fit = deriveCalibratedTokenFitV1({
    profile: profile.data,
    policy: policy.data,
    observations: observations.data,
    expectedProfileDigest: profileDigest,
    localInputTokenEstimate: bound.data.maximumProviderRequestUtf8Bytes,
    reservedOutputTokens: route.reservedOutputTokens,
    contextTokenLimit: route.contextWindowTokens,
    maxOutputTokens: route.maxOutputTokens,
    evaluatedAtUtc: input.evaluatedAtUtc,
  });
  if (!fit.ok) return { ok: false, reason: "CALIBRATION_UNAVAILABLE" };
  const matchedIds = observations.data.filter((sample) => sample.profileDigest === profileDigest
    && sample.modalityProfileDigest === profile.data.modalityProfileDigest
    && Date.parse(sample.observedAtUtc) <= Date.parse(input.evaluatedAtUtc)
    && Date.parse(input.evaluatedAtUtc) - Date.parse(sample.observedAtUtc) <= policy.data.maximumObservationAgeMs)
    .map((sample) => sample.observationId).sort();
  if (matchedIds.length !== fit.evidence.sampleCount) return { ok: false, reason: "CALIBRATION_UNAVAILABLE" };
  const body = FutureInputTokenFitEvidenceV1Body.safeParse({
    schemaVersion: 1,
    assurance: "byte_ceiling_with_empirical_margin_not_guarantee",
    futureInputBoundDigest: bound.data.digest,
    providerRequestByteCeiling: bound.data.maximumProviderRequestUtf8Bytes,
    profileDigest,
    policyDigest: policy.data.digest,
    calibrationDigest: fit.evidence.calibrationDigest,
    apiSurface: route.apiSurface,
    requestedModelId: route.requestedModelId,
    deploymentRevisionId: route.deploymentRevisionId,
    routeRevision: route.routeRevision,
    adapterRevision: route.adapterRevision,
    serializerRevision: profile.data.serializerRevision,
    tokenizerRevision: profile.data.tokenizerRevision,
    modalityProfileDigest: profile.data.modalityProfileDigest,
    localInputTokenCeiling: bound.data.maximumProviderRequestUtf8Bytes,
    maximumObservedPositiveErrorTokens: fit.evidence.maximumObservedPositiveErrorTokens,
    maximumObservedPositiveErrorPpm: fit.evidence.maximumObservedPositiveErrorPpm,
    appliedSafetyMarginTokens: fit.evidence.appliedSafetyMarginTokens,
    inputTokenUpperBound: fit.evidence.inputTokenUpper,
    maxInputTokens: route.contextWindowTokens - route.reservedOutputTokens,
    reservedOutputTokens: route.reservedOutputTokens,
    maxOutputTokens: route.maxOutputTokens,
    contextWindowTokens: route.contextWindowTokens,
    sampleCount: fit.evidence.sampleCount,
    contributingObservationIds: matchedIds,
    newestObservationAtUtc: fit.evidence.newestObservationAtUtc,
    measuredAtUtc: input.evaluatedAtUtc,
    validUntilUtc: fit.evidence.validUntilUtc,
  });
  const evidence = body.success ? FutureInputTokenFitEvidenceV1.safeParse({
    ...body.data, digest: digestJson(body.data),
  }) : null;
  return evidence?.success ? { ok: true, evidence: evidence.data } : { ok: false, reason: "RECEIPT_INVALID" };
}
