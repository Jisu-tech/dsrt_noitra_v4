import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ExecutionRequestProofV1,
  type ExecutionRequestProof,
} from "@noitra/contracts/v1";
import {
  deriveCalibratedTokenFitV1,
  TokenCounterProfileV1,
  TokenFitCalibrationPolicyV1,
  ProviderTokenUsageObservationV1,
} from "@noitra/planning";
import {
  ExecutionRequestProofV2Body,
  ExecutionTokenFitEvidenceV2Body,
  DataClassificationDispatchProofV1,
} from "@noitra/contracts/v2";
import {
  sealExecutionRequestProofV2,
  sealExecutionTokenFitEvidenceV2,
  verifyExecutionTokenFitBindingV2,
  verifyTokenCounterProfileV2,
} from "@noitra/execution";
import { z } from "zod";

export type ExecutionTokenFitProofV2Result =
  | { ok: false; reason: "REQUEST_PROOF_INVALID" | "ESTIMATE_INVALID" | "PROFILE_INVALID"
      | "CLASSIFICATION_PROOF_INVALID" | "CALIBRATION_SOURCE_INVALID" | "CALIBRATION_UNAVAILABLE" | "TOKEN_FIT_RECEIPT_INVALID" }
  | {
      ok: true;
      profile: z.infer<typeof TokenCounterProfileV1>;
      profileDigest: string;
      evidence: z.infer<typeof import("@noitra/contracts/v2").ExecutionTokenFitEvidenceV2>;
      requestProof: z.infer<typeof import("@noitra/contracts/v2").ExecutionRequestProofV2>;
      calibrationBody: Record<string, unknown>;
      canonicalCalibrationBody: string;
    };

/** Build an exact-profile V2 proof from local estimation and persisted calibration. */
export function deriveExecutionTokenFitProofV2(input: {
  requestProof: unknown;
  estimate: unknown;
  routeRevision: string;
  calibration: { profile: unknown; policy: unknown; observations: unknown };
  evaluatedAtUtc: string;
}): ExecutionTokenFitProofV2Result {
  const request = ExecutionRequestProofV1.safeParse(input.requestProof);
  if (!request.success) return { ok: false, reason: "REQUEST_PROOF_INVALID" };
  if (request.data.dataClassificationDispatchProof !== undefined) {
    const classificationProof = DataClassificationDispatchProofV1.safeParse(request.data.dataClassificationDispatchProof);
    if (!classificationProof.success
      || classificationProof.data.requestPayloadDigest !== request.data.requestPayloadDigest
      || classificationProof.data.routeBindingDigest !== request.data.routeBindingDigest
      || classificationProof.data.exactClassification.dataClassificationDigest !== request.data.dataClassificationDigest
      || digestJson(classificationProof.data.exactClassification.requiredDataClasses)
        !== digestJson(request.data.requiredDataClasses)
      || classificationProof.data.routeAuthority.kind !== "future_upper_set") {
      return { ok: false, reason: "CLASSIFICATION_PROOF_INVALID" };
    }
  }
  const estimate = z.strictObject({
    schemaVersion: z.literal(1),
    assurance: z.literal("local_estimate_requires_calibration"),
    apiSurface: z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1"]),
    requestedModelId: z.string().min(1).max(512),
    serializerRevision: z.string().min(1).max(128),
    tokenizerRevision: z.string().min(1).max(128),
    tokenizerMode: z.enum(["model_mapped_tiktoken", "cross_provider_proxy_tiktoken"]),
    modalities: z.tuple([z.literal("text")]),
    inputTokenEstimate: z.number().int().min(0).max(2_147_483_647),
    requestPayloadDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }).safeParse(input.estimate);
  if (!estimate.success || estimate.data.requestedModelId !== request.data.requestedModelId
    || estimate.data.requestPayloadDigest !== request.data.requestPayloadDigest
    || estimate.data.serializerRevision !== "noitra-provider-request-json-c14n-v1"

    || (estimate.data.apiSurface === "openai_chat_completions_sse_v1"
      && request.data.adapterRevision !== "noitra.openai.chat-completions-sse.v1")
    || (estimate.data.apiSurface === "fireworks_chat_completions_sse_v1"
      && (estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"
        || request.data.adapterRevision !== "noitra.fireworks.chat-completions-sse.v1"))
    || (estimate.data.apiSurface === "anthropic_messages_sse_v1"
      && (estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"
        || request.data.adapterRevision !== "noitra.anthropic.messages-sse.v1"))
    || (estimate.data.apiSurface === "xai_responses_sse_v1"
      && (estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"
        || request.data.adapterRevision !== "noitra.xai.responses-sse.v1"))
    || (estimate.data.apiSurface === "cohere_chat_v2_sse_v1"
      && (estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"
        || request.data.adapterRevision !== "noitra.cohere.chat-v2-sse.v1"))
    || (estimate.data.apiSurface === "mistral_chat_completions_sse_v1"
      && (estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"
        || request.data.adapterRevision !== "noitra.mistral.chat-completions-sse.v1"))
    || (estimate.data.apiSurface === "openrouter_chat_completions_sse_v1"
      && (estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken"
        || request.data.adapterRevision !== "noitra.openrouter.chat-completions-sse.v1"))) {
    return { ok: false, reason: "ESTIMATE_INVALID" };
  }

  const profile = TokenCounterProfileV1.safeParse({
    schemaVersion: 1,
    providerId: request.data.providerId,
    requestedModelId: request.data.requestedModelId,
    modelRevision: request.data.deploymentRevisionId,
    apiSurface: estimate.data.apiSurface,
    routeRevision: input.routeRevision,
    adapterRevision: request.data.adapterRevision,
    serializerRevision: estimate.data.serializerRevision,
    tokenizerRevision: estimate.data.tokenizerRevision,
    modalityKinds: ["text"],
    modalityProfileDigest: digestJson({ schemaVersion: 1, modalityKinds: ["text"] }),
  });
  if (!profile.success) return { ok: false, reason: "PROFILE_INVALID" };
  const profileDigest = digestJson(profile.data);
  const calibrationProfile = TokenCounterProfileV1.safeParse(input.calibration.profile);
  const policy = TokenFitCalibrationPolicyV1.safeParse(input.calibration.policy);
  const observations = z.array(ProviderTokenUsageObservationV1).max(20_000).safeParse(input.calibration.observations);
  if (!calibrationProfile.success || !policy.success || !observations.success
    || digestJson(calibrationProfile.data) !== profileDigest
    || observations.data.some((sample) => sample.profileDigest !== profileDigest
      || sample.modalityProfileDigest !== profile.data.modalityProfileDigest)) {
    return { ok: false, reason: "CALIBRATION_SOURCE_INVALID" };
  }

  const fit = deriveCalibratedTokenFitV1({
    profile: profile.data,
    policy: policy.data,
    observations: observations.data,
    expectedProfileDigest: profileDigest,
    localInputTokenEstimate: estimate.data.inputTokenEstimate,
    reservedOutputTokens: request.data.reservedOutputTokens,
    contextTokenLimit: request.data.contextWindowTokens,
    maxOutputTokens: request.data.maxOutputTokens,
    evaluatedAtUtc: input.evaluatedAtUtc,
  });
  if (!fit.ok) return { ok: false, reason: "CALIBRATION_UNAVAILABLE" };
  const evaluatedAt = Date.parse(input.evaluatedAtUtc);
  const matchedObservationIds = observations.data.filter((sample) => {
    const observedAt = Date.parse(sample.observedAtUtc);
    return sample.profileDigest === profileDigest
      && sample.modalityProfileDigest === profile.data.modalityProfileDigest
      && observedAt <= evaluatedAt
      && evaluatedAt - observedAt <= policy.data.maximumObservationAgeMs;
  }).map((sample) => sample.observationId).sort();
  if (matchedObservationIds.length !== fit.evidence.sampleCount) {
    return { ok: false, reason: "CALIBRATION_SOURCE_INVALID" };
  }
  const matchedObservations = observations.data.filter((sample) => matchedObservationIds.includes(sample.observationId))
    .sort((left, right) => left.observationId < right.observationId ? -1
      : left.observationId > right.observationId ? 1 : 0);
  const calibrationBody = {
    schemaVersion: 1,
    assurance: "empirical_margin_not_guarantee",
    profileDigest,
    policyDigest: policy.data.digest,
    observations: matchedObservations.map((sample) => ({
      observationId: sample.observationId,
      attemptId: sample.attemptId,
      requestPayloadDigest: sample.requestPayloadDigest,
      sourceDigest: sample.sourceDigest,
      providerReportedInputTokens: sample.providerReportedInputTokens,
      localInputTokenEstimate: sample.localInputTokenEstimate,
      observedAtUtc: sample.observedAtUtc,
    })),
  };
  if (digestJson(calibrationBody) !== fit.evidence.calibrationDigest) {
    return { ok: false, reason: "CALIBRATION_SOURCE_INVALID" };
  }
  const canonicalCalibrationBody = canonicalJson(calibrationBody);

  const evidenceBody = ExecutionTokenFitEvidenceV2Body.safeParse({
    schemaVersion: 2,
    assurance: "empirical_margin_not_guarantee",
    requestPayloadDigest: request.data.requestPayloadDigest,
    profileDigest,
    policyDigest: policy.data.digest,
    calibrationDigest: fit.evidence.calibrationDigest,
    modalityProfileDigest: profile.data.modalityProfileDigest,
    modalityKinds: profile.data.modalityKinds,
    localInputTokenEstimate: fit.evidence.localInputTokenEstimate,
    maximumObservedPositiveErrorTokens: fit.evidence.maximumObservedPositiveErrorTokens,
    maximumObservedPositiveErrorPpm: fit.evidence.maximumObservedPositiveErrorPpm,
    appliedSafetyMarginTokens: fit.evidence.appliedSafetyMarginTokens,
    inputTokenUpperBound: fit.evidence.inputTokenUpper,
    maxInputTokens: request.data.maxInputTokens,
    reservedOutputTokens: fit.evidence.reservedOutputTokens,
    maxOutputTokens: fit.evidence.maxOutputTokens,
    contextWindowTokens: fit.evidence.contextTokenLimit,
    sampleCount: fit.evidence.sampleCount,
    contributingObservationIds: matchedObservationIds,
    newestObservationAtUtc: fit.evidence.newestObservationAtUtc,
    measuredAtUtc: input.evaluatedAtUtc,
    validUntilUtc: fit.evidence.validUntilUtc,
  });
  if (!evidenceBody.success) return { ok: false, reason: "TOKEN_FIT_RECEIPT_INVALID" };
  const evidence = sealExecutionTokenFitEvidenceV2(evidenceBody.data);
  if (!evidence) return { ok: false, reason: "TOKEN_FIT_RECEIPT_INVALID" };

  const {
    schemaVersion: _schemaVersion,
    digest: _digest,
    tokenCountMethod: _tokenCountMethod,
    tokenCountMethodRevision: _tokenCountMethodRevision,
    tokenizerRevision: _tokenizerRevision,
    tokenCountEvidenceDigest: _tokenCountEvidenceDigest,
    ...sharedRequestFields
  } = request.data satisfies ExecutionRequestProof;
  const proofBody = ExecutionRequestProofV2Body.safeParse({
    ...sharedRequestFields,
    schemaVersion: 2,
    createdAtUtc: input.evaluatedAtUtc,
    routeRevision: profile.data.routeRevision,
    localInputTokenEstimate: estimate.data.inputTokenEstimate,
    inputTokenUpperBound: fit.evidence.inputTokenUpper,
    tokenCounterProfileDigest: profileDigest,
    calibrationPolicyDigest: policy.data.digest,
    calibrationDigest: fit.evidence.calibrationDigest,
    tokenFitEvidenceDigest: evidence.digest,
  });
  if (!proofBody.success) return { ok: false, reason: "TOKEN_FIT_RECEIPT_INVALID" };
  const requestProof = sealExecutionRequestProofV2(proofBody.data);
  if (!requestProof || !verifyTokenCounterProfileV2(profile.data, profileDigest)
    || !verifyExecutionTokenFitBindingV2(requestProof, evidence, input.evaluatedAtUtc).ok) {
    return { ok: false, reason: "TOKEN_FIT_RECEIPT_INVALID" };
  }
  return { ok: true, profile: profile.data, profileDigest, evidence, requestProof,
    calibrationBody, canonicalCalibrationBody };
}
