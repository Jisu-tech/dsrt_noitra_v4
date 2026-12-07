import { digestJson } from "@noitra/admission";
import { TokenCounterProfileV2 } from "@noitra/contracts/v2";
import {
  buildProviderRequestPayloadV1,
  buildVerifiedProviderEndpointConfigV1,
  classifyProviderTextPromptV1,
  estimateProviderInputTokensLocallyV1,
  PROVIDER_REQUEST_MAX_BYTES_V1,
  ProviderTextPromptV1,
  sealExecutionTokenFitEvidenceV2,
} from "@noitra/execution";
import { deriveCalibratedTokenFitV1 } from "@noitra/planning";
import { readRoutingTokenFitCalibrationSourceV2 } from "./routing-token-calibration-source.js";
import type { readWorkByokBaselineRoutingSourceV1 } from "./work-byok-baseline-routing-source-v1.js";
import type { Pool } from "pg";
import { z } from "zod";

/** Serialize the exact admitted raw prompt, derive its model-aware local estimate,
 * and read only matching persisted calibration under the current routing lease. */
export async function prepareWorkByokBaselineRouteRequestV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  source: Awaited<ReturnType<typeof readWorkByokBaselineRoutingSourceV1>>;
}) {
  const source = input.source;
  const runtime = source.routeRuntime;
  const allowedClasses = new Set(source.credentialAllowedDataClasses);
  const prompt = ProviderTextPromptV1.safeParse({
    systemText: null,
    messages: [{ role: "user", content: source.intake.body.originalText }],
  });
  if (!prompt.success || !z.uuid().safeParse(input.workerId).success) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_REQUEST_INPUT_INVALID");
  }

  const endpoint = buildVerifiedProviderEndpointConfigV1({
    registryConfig: runtime.endpointConfig,
    expectedProviderId: runtime.providerId,
    expectedConfigKey: runtime.routeRevision,
    expectedConfigDigest: source.effectiveRouteBinding.configDigest,
  });
  if (!endpoint.ok || endpoint.endpointConfig.apiSurface !== runtime.apiSurface
    || endpoint.endpointConfig.adapterRevision !== runtime.adapterRevision) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_ENDPOINT_INVALID");
  }

  const classification = classifyProviderTextPromptV1(prompt.data);
  if (!classification.ok || classification.apiSurface !== null
    || classification.receipt.requiredDataClasses.some((item) => !allowedClasses.has(item))) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_CLASSIFICATION_DENIED");
  }

  const tokenHold = BigInt(source.resourceHolds.find((hold) => hold.resourceUnit === "token")?.reservedUnits ?? "0");
  const initialOutputBound = [BigInt(runtime.maxOutputTokens), BigInt(runtime.contextWindowTokens - 1), tokenHold]
    .reduce((left, right) => left < right ? left : right);
  let outputTokens = Number(initialOutputBound);
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 1) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_TOKEN_HOLD_TOO_SMALL");
  }

  let payloadBytes: Uint8Array | undefined;
  let estimate: Extract<ReturnType<typeof estimateProviderInputTokensLocallyV1>, { ok: true }> ["estimate"] | undefined;
  let outputStable = false;
  for (let pass = 0; pass < 8; pass += 1) {
    const payload = buildProviderRequestPayloadV1({ schemaVersion: 1,
      apiSurface: runtime.apiSurface, requestedModelId: runtime.requestedModelId,
      reservedOutputTokens: outputTokens, maxOutputTokens: runtime.maxOutputTokens,
      maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1, prompt: prompt.data });
    if (!payload.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_SERIALIZATION_${payload.reason}`);
    const local = estimateProviderInputTokensLocallyV1({ apiSurface: runtime.apiSurface,
      requestedModelId: runtime.requestedModelId, requestPayloadBytes: payload.bytes });
    if (!local.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_LOCAL_ESTIMATE_${local.reason}`);
    payloadBytes = payload.bytes;
    estimate = local.estimate;
    const remaining = tokenHold - BigInt(estimate.inputTokenEstimate);
    if (remaining < 1n) throw new Error("WORK_BYOK_BASELINE_ROUTE_TOKEN_HOLD_TOO_SMALL");
    const adjustedOutput = Math.min(outputTokens, runtime.maxOutputTokens, Number(remaining));
    if (adjustedOutput === outputTokens) { outputStable = true; break; }
    outputTokens = adjustedOutput;
  }
  if (!payloadBytes || !estimate || !outputStable) throw new Error("WORK_BYOK_BASELINE_ROUTE_REQUEST_NOT_BUILT");

  const tokenCounterProfile = TokenCounterProfileV2.safeParse({
    schemaVersion: 1,
    providerId: runtime.providerId,
    requestedModelId: runtime.requestedModelId,
    modelRevision: runtime.deploymentRevisionId,
    apiSurface: runtime.apiSurface,
    routeRevision: runtime.routeRevision,
    adapterRevision: runtime.adapterRevision,
    serializerRevision: estimate.serializerRevision,
    tokenizerRevision: estimate.tokenizerRevision,
    modalityKinds: ["text"],
    modalityProfileDigest: digestJson({ schemaVersion: 1, modalityKinds: ["text"] }),
  });
  if (!tokenCounterProfile.success) throw new Error("WORK_BYOK_BASELINE_TOKEN_PROFILE_INVALID");
  const calibration = await readRoutingTokenFitCalibrationSourceV2({
    pool: input.pool, workerId: input.workerId, claim: input.claim, profile: tokenCounterProfile.data,
  });
  if (calibration.profileDigest !== digestJson(tokenCounterProfile.data)) {
    throw new Error("WORK_BYOK_BASELINE_TOKEN_PROFILE_SCOPE_MISMATCH");
  }
  const evaluatedAtUtc = new Date().toISOString();
  let tokenFitEvidence: ReturnType<typeof sealExecutionTokenFitEvidenceV2> = null;
  let fitStable = false;
  for (let pass = 0; pass < 8; pass += 1) {
    // Bound the output ceiling using the same current matched samples before
    // invoking the fit kernel, which correctly rejects a context overflow.
    // The kernel below remains the authority for minimum samples and receipt.
    const evaluatedAtMs = Date.parse(evaluatedAtUtc);
    const matchedSamples = calibration.observations.filter((sample) => {
      const observedAt = Date.parse(sample.observedAtUtc);
      return sample.profileDigest === calibration.profileDigest
        && sample.modalityProfileDigest === tokenCounterProfile.data.modalityProfileDigest
        && observedAt <= evaluatedAtMs
        && evaluatedAtMs - observedAt <= calibration.policy.maximumObservationAgeMs;
    });
    let maxPositiveErrorTokens = 0;
    let maxPositiveErrorPpm = 0;
    for (const sample of matchedSamples) {
      const error = sample.providerReportedInputTokens - sample.localInputTokenEstimate;
      if (error > 0) {
        maxPositiveErrorTokens = Math.max(maxPositiveErrorTokens, error);
        maxPositiveErrorPpm = Math.max(maxPositiveErrorPpm,
          Math.ceil(error * 1_000_000 / Math.max(1, sample.localInputTokenEstimate)));
      }
    }
    const estimatedInput = BigInt(estimate.inputTokenEstimate);
    const scaledError = ceilPpm(estimatedInput, BigInt(maxPositiveErrorPpm));
    const safetyMargin = BigInt(calibration.policy.safetyMarginTokens)
      + ceilPpm(estimatedInput, BigInt(calibration.policy.safetyMarginPpm));
    const conservativeInputBoundBig = estimatedInput
      + (BigInt(maxPositiveErrorTokens) > scaledError ? BigInt(maxPositiveErrorTokens) : scaledError) + safetyMargin;
    if (conservativeInputBoundBig > 2_147_483_647n) {
      throw new Error("WORK_BYOK_BASELINE_TOKEN_FIT_ARITHMETIC_INVALID");
    }
    const conservativeInputBound = Number(conservativeInputBoundBig);
    const safeOutputBound = Math.min(outputTokens, runtime.maxOutputTokens,
      runtime.contextWindowTokens - conservativeInputBound,
      Number(tokenHold - BigInt(conservativeInputBound)));
    if (!Number.isSafeInteger(safeOutputBound) || safeOutputBound < 1) {
      throw new Error("WORK_BYOK_BASELINE_ROUTE_TOKEN_HOLD_TOO_SMALL");
    }
    if (safeOutputBound !== outputTokens) {
      outputTokens = safeOutputBound;
      const payload = buildProviderRequestPayloadV1({ schemaVersion: 1,
        apiSurface: runtime.apiSurface, requestedModelId: runtime.requestedModelId,
        reservedOutputTokens: outputTokens, maxOutputTokens: runtime.maxOutputTokens,
        maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1, prompt: prompt.data });
      if (!payload.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_SERIALIZATION_${payload.reason}`);
      const local = estimateProviderInputTokensLocallyV1({ apiSurface: runtime.apiSurface,
        requestedModelId: runtime.requestedModelId, requestPayloadBytes: payload.bytes });
      if (!local.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_LOCAL_ESTIMATE_${local.reason}`);
      payloadBytes = payload.bytes;
      estimate = local.estimate;
      continue;
    }
    const fit = deriveCalibratedTokenFitV1({
      profile: calibration.profile,
      policy: calibration.policy,
      observations: calibration.observations,
      expectedProfileDigest: calibration.profileDigest,
      localInputTokenEstimate: estimate.inputTokenEstimate,
      reservedOutputTokens: outputTokens,
      contextTokenLimit: runtime.contextWindowTokens,
      maxOutputTokens: runtime.maxOutputTokens,
      evaluatedAtUtc,
    });
    if (!fit.ok) throw new Error(`WORK_BYOK_BASELINE_TOKEN_FIT_${fit.reason}`);

    const matchedObservationIds = matchedSamples.map((sample) => sample.observationId).sort();
    if (matchedObservationIds.length !== fit.evidence.sampleCount) {
      throw new Error("WORK_BYOK_BASELINE_TOKEN_FIT_SOURCE_MISMATCH");
    }

    const candidateEvidence = sealExecutionTokenFitEvidenceV2({
      schemaVersion: 2,
      assurance: "empirical_margin_not_guarantee",
      requestPayloadDigest: estimate.requestPayloadDigest,
      profileDigest: calibration.profileDigest,
      policyDigest: calibration.policyDigest,
      calibrationDigest: fit.evidence.calibrationDigest,
      modalityProfileDigest: tokenCounterProfile.data.modalityProfileDigest,
      modalityKinds: tokenCounterProfile.data.modalityKinds,
      localInputTokenEstimate: fit.evidence.localInputTokenEstimate,
      maximumObservedPositiveErrorTokens: fit.evidence.maximumObservedPositiveErrorTokens,
      maximumObservedPositiveErrorPpm: fit.evidence.maximumObservedPositiveErrorPpm,
      appliedSafetyMarginTokens: fit.evidence.appliedSafetyMarginTokens,
      inputTokenUpperBound: fit.evidence.inputTokenUpper,
      maxInputTokens: runtime.contextWindowTokens - outputTokens,
      reservedOutputTokens: fit.evidence.reservedOutputTokens,
      maxOutputTokens: fit.evidence.maxOutputTokens,
      contextWindowTokens: fit.evidence.contextTokenLimit,
      sampleCount: fit.evidence.sampleCount,
      contributingObservationIds: matchedObservationIds,
      newestObservationAtUtc: fit.evidence.newestObservationAtUtc,
      measuredAtUtc: evaluatedAtUtc,
      validUntilUtc: fit.evidence.validUntilUtc,
    });
    if (!candidateEvidence) throw new Error("WORK_BYOK_BASELINE_TOKEN_FIT_RECEIPT_INVALID");

    const remainingHold = tokenHold - BigInt(candidateEvidence.inputTokenUpperBound);
    if (remainingHold < 1n) throw new Error("WORK_BYOK_BASELINE_ROUTE_TOKEN_HOLD_TOO_SMALL");
    const adjustedOutput = Math.min(outputTokens, Number(remainingHold));
    if (adjustedOutput !== outputTokens) {
      outputTokens = adjustedOutput;
      const payload = buildProviderRequestPayloadV1({ schemaVersion: 1,
        apiSurface: runtime.apiSurface, requestedModelId: runtime.requestedModelId,
        reservedOutputTokens: outputTokens, maxOutputTokens: runtime.maxOutputTokens,
        maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1, prompt: prompt.data });
      if (!payload.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_SERIALIZATION_${payload.reason}`);
      const local = estimateProviderInputTokensLocallyV1({ apiSurface: runtime.apiSurface,
        requestedModelId: runtime.requestedModelId, requestPayloadBytes: payload.bytes });
      if (!local.ok) throw new Error(`WORK_BYOK_BASELINE_ROUTE_LOCAL_ESTIMATE_${local.reason}`);
      payloadBytes = payload.bytes;
      estimate = local.estimate;
      continue;
    }
    tokenFitEvidence = candidateEvidence;
    fitStable = true;
    break;
  }
  if (!fitStable || !tokenFitEvidence || !payloadBytes || !estimate
    || tokenFitEvidence.requestPayloadDigest !== estimate.requestPayloadDigest
    || BigInt(tokenFitEvidence.inputTokenUpperBound) + BigInt(outputTokens) > tokenHold) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_TOKEN_FIT_UNAVAILABLE");
  }

  return {
    prompt: prompt.data,
    classification: classification.receipt,
    endpointConfig: endpoint.endpointConfig,
    requestPayload: payloadBytes,
    requestPayloadDigest: estimate.requestPayloadDigest,
    requestPayloadBytes: payloadBytes.byteLength,
    localEstimate: estimate,
    tokenCounterProfile: tokenCounterProfile.data,
    tokenCounterProfileDigest: digestJson(tokenCounterProfile.data),
    calibration,
    tokenFitEvidence,
    evaluatedAtUtc,
    inputTokenEstimate: estimate.inputTokenEstimate,
    inputTokenMaximum: runtime.contextWindowTokens - outputTokens,
    reservedOutputTokens: outputTokens,
    contextWindowTokens: runtime.contextWindowTokens,
  };
}

function ceilPpm(value: bigint, ppm: bigint): bigint {
  return (value * ppm + 999_999n) / 1_000_000n;
}
