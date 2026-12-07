import { digestJson } from "@noitra/admission";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const ProviderModelId = z.string().min(1).max(512).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const TokenCount = z.number().int().min(0).max(2_147_483_647);
const Modality = z.enum(["text", "image", "audio", "video", "document", "tool", "structured_output"]);
const ModalityKinds = z.array(Modality).min(1).max(7)
  .refine((items) => new Set(items).size === items.length
    && items.every((item, index) => index === 0 || items[index - 1]! < item));

/** A model/surface/serializer/tokenizer/modality combination is one calibration stratum. */
export const TokenCounterProfileV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerId: z.uuid(),
  requestedModelId: ProviderModelId,
  modelRevision: Identifier,
  apiSurface: Identifier,
  routeRevision: Identifier,
  adapterRevision: Identifier,
  serializerRevision: Identifier,
  tokenizerRevision: Identifier,
  modalityKinds: ModalityKinds,
  modalityProfileDigest: Digest,
}).superRefine((profile, ctx) => {
  if (digestJson({ schemaVersion: 1, modalityKinds: profile.modalityKinds }) !== profile.modalityProfileDigest) {
    ctx.addIssue({ code: "custom", path: ["modalityProfileDigest"], message: "Modality profile digest mismatch." });
  }
});

export type TokenCounterProfileV1 = z.infer<typeof TokenCounterProfileV1>;

/** Content-free provider usage samples collected from finished attempts. */
export const ProviderTokenUsageObservationV1 = z.strictObject({
  observationId: z.uuid(),
  attemptId: z.uuid(),
  requestPayloadDigest: Digest,
  sourceDigest: Digest,
  profileDigest: Digest,
  modalityProfileDigest: Digest,
  localInputTokenEstimate: TokenCount,
  providerReportedInputTokens: TokenCount,
  observedAtUtc: z.iso.datetime(),
});

export type ProviderTokenUsageObservationV1 = z.infer<typeof ProviderTokenUsageObservationV1>;

/** Deployment policy for empirical calibration; values must come from a pinned source. */
export const TokenFitCalibrationPolicyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  policyRevisionId: z.uuid(),
  policyRevision: Identifier,
  minimumSampleCount: z.number().int().min(8).max(100_000),
  maximumObservationAgeMs: z.number().int().min(1).max(31_536_000_000),
  safetyMarginTokens: TokenCount,
  safetyMarginPpm: z.number().int().min(0).max(10_000_000),
  validUntilUtc: z.iso.datetime(),
  digest: Digest,
}).superRefine((policy, ctx) => {
  const { digest, ...body } = policy;
  if (digestJson(body) !== digest) ctx.addIssue({ code: "custom", path: ["digest"], message: "Calibration policy digest mismatch." });
});

export type TokenFitCalibrationPolicyV1 = z.infer<typeof TokenFitCalibrationPolicyV1>;

const CalibratedTokenFitEvidenceShapeV1 = z.strictObject({
  schemaVersion: z.literal(1),
  assurance: z.literal("empirical_margin_not_guarantee"),
  profileDigest: Digest,
  policyDigest: Digest,
  calibrationDigest: Digest,
  modalityProfileDigest: Digest,
  localInputTokenEstimate: TokenCount,
  maximumObservedPositiveErrorTokens: TokenCount,
  maximumObservedPositiveErrorPpm: z.number().int().min(0).max(2_147_483_647),
  appliedSafetyMarginTokens: TokenCount,
  inputTokenUpper: TokenCount,
  reservedOutputTokens: TokenCount,
  contextTokenLimit: z.number().int().min(1).max(2_147_483_647),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647),
  sampleCount: z.number().int().min(8).max(100_000),
  newestObservationAtUtc: z.iso.datetime(),
  validUntilUtc: z.iso.datetime(),
}).superRefine((evidence, ctx) => {
  if (evidence.inputTokenUpper < evidence.localInputTokenEstimate
    || evidence.inputTokenUpper + evidence.reservedOutputTokens > evidence.contextTokenLimit
    || evidence.reservedOutputTokens > evidence.maxOutputTokens
    || Date.parse(evidence.newestObservationAtUtc) >= Date.parse(evidence.validUntilUtc)) {
    ctx.addIssue({ code: "custom", message: "Calibrated token fit must remain conservative, in-context, and time bounded." });
  }
});

export const CalibratedTokenFitEvidenceBodyV1 = CalibratedTokenFitEvidenceShapeV1;
export const CalibratedTokenFitEvidenceV1 = z.strictObject({
  ...CalibratedTokenFitEvidenceShapeV1.shape,
  digest: Digest,
}).superRefine((evidence, ctx) => {
  const { digest, ...body } = evidence;
  if (digestJson(body) !== digest) ctx.addIssue({ code: "custom", path: ["digest"], message: "Calibrated token-fit evidence digest mismatch." });
});
export type CalibratedTokenFitEvidenceV1 = z.infer<typeof CalibratedTokenFitEvidenceV1>;

export function sealCalibratedTokenFitEvidenceV1(value: unknown): CalibratedTokenFitEvidenceV1 | null {
  const parsed = CalibratedTokenFitEvidenceShapeV1.safeParse(value);
  return parsed.success ? CalibratedTokenFitEvidenceV1.parse({ ...parsed.data, digest: digestJson(parsed.data) }) : null;
}

export type CalibratedTokenFitResultV1 =
  | { ok: false; reason: "PROFILE_INVALID" | "POLICY_INVALID" | "OBSERVATIONS_INVALID" | "OBSERVATIONS_DUPLICATE"
      | "PROFILE_CALIBRATION_MISMATCH" | "CALIBRATION_SAMPLE_COUNT_INSUFFICIENT" | "CALIBRATION_STALE"
      | "OBSERVATION_FROM_FUTURE" | "TOKEN_ARITHMETIC_OVERFLOW" | "CONTEXT_LIMIT_UNCERTAIN" } 
  | { ok: true; evidence: CalibratedTokenFitEvidenceV1 };

/**
 * Derive a conservative empirical planning bound from provider usage, without
 * claiming it guarantees future provider token counts. Samples must match the
 * exact model/API/route/adapter/serializer/tokenizer/modality profile.
 */
export function deriveCalibratedTokenFitV1(input: {
  profile: unknown;
  policy: unknown;
  observations: unknown;
  expectedProfileDigest: string;
  localInputTokenEstimate: number;
  reservedOutputTokens: number;
  contextTokenLimit: number;
  maxOutputTokens: number;
  evaluatedAtUtc: string;
}): CalibratedTokenFitResultV1 {
  const profile = TokenCounterProfileV1.safeParse(input.profile);
  if (!profile.success) return { ok: false, reason: "PROFILE_INVALID" };
  const policy = TokenFitCalibrationPolicyV1.safeParse(input.policy);
  if (!policy.success) return { ok: false, reason: "POLICY_INVALID" };
  const observations = z.array(ProviderTokenUsageObservationV1).max(100_000).safeParse(input.observations);
  if (!observations.success || observations.data.length === 0) return { ok: false, reason: "OBSERVATIONS_INVALID" };
  if (!Digest.safeParse(input.expectedProfileDigest).success
    || digestJson(profile.data) !== input.expectedProfileDigest
    || !z.iso.datetime().safeParse(input.evaluatedAtUtc).success
    || !Number.isSafeInteger(input.localInputTokenEstimate) || input.localInputTokenEstimate < 0
    || input.localInputTokenEstimate > 2_147_483_647
    || !Number.isSafeInteger(input.reservedOutputTokens) || input.reservedOutputTokens < 0
    || !Number.isSafeInteger(input.contextTokenLimit) || input.contextTokenLimit < 1
    || input.contextTokenLimit > 2_147_483_647
    || !Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1
    || input.maxOutputTokens > 2_147_483_647
    || input.reservedOutputTokens > input.maxOutputTokens) {
    return { ok: false, reason: "PROFILE_CALIBRATION_MISMATCH" };
  }
  if (new Set(observations.data.map((item) => item.observationId)).size !== observations.data.length
    || new Set(observations.data.map((item) => item.attemptId)).size !== observations.data.length) {
    return { ok: false, reason: "OBSERVATIONS_DUPLICATE" };
  }

  const evaluatedAtMs = Date.parse(input.evaluatedAtUtc);
  const validUntilMs = Date.parse(policy.data.validUntilUtc);
  if (evaluatedAtMs >= validUntilMs) return { ok: false, reason: "CALIBRATION_STALE" };
  const profileDigest = digestJson(profile.data);
  const matched: ProviderTokenUsageObservationV1[] = [];
  for (const observation of observations.data) {
    const observedAtMs = Date.parse(observation.observedAtUtc);
    if (observedAtMs > evaluatedAtMs) return { ok: false, reason: "OBSERVATION_FROM_FUTURE" };
    if (observation.profileDigest !== profileDigest
      || observation.modalityProfileDigest !== profile.data.modalityProfileDigest) continue;
    if (evaluatedAtMs - observedAtMs > policy.data.maximumObservationAgeMs) continue;
    matched.push(observation);
  }
  if (matched.length < policy.data.minimumSampleCount) {
    return { ok: false, reason: "CALIBRATION_SAMPLE_COUNT_INSUFFICIENT" };
  }

  let maximumPositiveErrorTokens = 0;
  let maximumPositiveErrorPpm = 0;
  for (const observation of matched) {
    const error = observation.providerReportedInputTokens - observation.localInputTokenEstimate;
    if (error <= 0) continue;
    maximumPositiveErrorTokens = Math.max(maximumPositiveErrorTokens, error);
    const relativePpm = Math.ceil(error * 1_000_000 / Math.max(1, observation.localInputTokenEstimate));
    maximumPositiveErrorPpm = Math.max(maximumPositiveErrorPpm, relativePpm);
  }

  const scaledError = Math.ceil(input.localInputTokenEstimate * maximumPositiveErrorPpm / 1_000_000);
  const appliedSafetyMarginTokens = policy.data.safetyMarginTokens
    + Math.ceil(input.localInputTokenEstimate * policy.data.safetyMarginPpm / 1_000_000);
  const uncertaintyTokens = Math.max(maximumPositiveErrorTokens, scaledError) + appliedSafetyMarginTokens;
  const inputTokenUpper = input.localInputTokenEstimate + uncertaintyTokens;
  if (![scaledError, appliedSafetyMarginTokens, uncertaintyTokens, inputTokenUpper].every(Number.isSafeInteger)
    || inputTokenUpper > 2_147_483_647) return { ok: false, reason: "TOKEN_ARITHMETIC_OVERFLOW" };
  if (inputTokenUpper + input.reservedOutputTokens > input.contextTokenLimit) {
    return { ok: false, reason: "CONTEXT_LIMIT_UNCERTAIN" };
  }

  const orderedObservations = [...matched].sort((left, right) => left.observationId < right.observationId ? -1
    : left.observationId > right.observationId ? 1 : 0);
  const calibrationBody = {
    schemaVersion: 1 as const,
    assurance: "empirical_margin_not_guarantee" as const,
    profileDigest,
    policyDigest: policy.data.digest,
    observations: orderedObservations.map((observation) => ({
      observationId: observation.observationId,
      attemptId: observation.attemptId,
      requestPayloadDigest: observation.requestPayloadDigest,
      sourceDigest: observation.sourceDigest,
      providerReportedInputTokens: observation.providerReportedInputTokens,
      localInputTokenEstimate: observation.localInputTokenEstimate,
      observedAtUtc: observation.observedAtUtc,
    })),
  };
  const newestObservationAtUtc = orderedObservations.reduce((newest, item) =>
    Date.parse(item.observedAtUtc) > Date.parse(newest) ? item.observedAtUtc : newest,
  orderedObservations[0]!.observedAtUtc);
  // Never let calibration evidence outlive the freshness window of any sample
  // that contributed to its error bound. A caller must recompute the fit after
  // that point so the minimum-sample requirement is checked again.
  const oldestObservationAtMs = orderedObservations.reduce((oldest, item) =>
    Math.min(oldest, Date.parse(item.observedAtUtc)), Number.POSITIVE_INFINITY);
  const evidenceValidUntilMs = Math.min(validUntilMs, oldestObservationAtMs + policy.data.maximumObservationAgeMs);
  if (!Number.isSafeInteger(evidenceValidUntilMs) || evidenceValidUntilMs <= evaluatedAtMs) {
    return { ok: false, reason: "CALIBRATION_STALE" };
  }
  const evidence = sealCalibratedTokenFitEvidenceV1({
      schemaVersion: 1,
      assurance: "empirical_margin_not_guarantee",
      profileDigest,
      policyDigest: policy.data.digest,
      calibrationDigest: digestJson(calibrationBody),
      modalityProfileDigest: profile.data.modalityProfileDigest,
      localInputTokenEstimate: input.localInputTokenEstimate,
      maximumObservedPositiveErrorTokens: maximumPositiveErrorTokens,
      maximumObservedPositiveErrorPpm: maximumPositiveErrorPpm,
      appliedSafetyMarginTokens,
      inputTokenUpper,
      reservedOutputTokens: input.reservedOutputTokens,
      contextTokenLimit: input.contextTokenLimit,
      maxOutputTokens: input.maxOutputTokens,
      sampleCount: matched.length,
      newestObservationAtUtc,
      validUntilUtc: new Date(evidenceValidUntilMs).toISOString(),
    });
  if (!evidence) return { ok: false, reason: "TOKEN_ARITHMETIC_OVERFLOW" };
  return { ok: true, evidence };
}
