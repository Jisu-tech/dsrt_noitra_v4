import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  ProviderTokenUsageObservationV1,
  TokenCounterProfileV1,
} from "@noitra/planning";
import type {
  ProviderTokenUsageObservation,
  TokenCounterProfile,
} from "@noitra/planning";
import {
  ExecutionRequestProofV1,
  ProviderInputTokenUsageV1,
} from "@noitra/contracts/v1";
import {
  PROVIDER_REQUEST_SERIALIZER_REVISION_V1,
  verifyProviderInputTokenUsageReceiptV1,
  type LocalProviderTokenEstimateV1,
} from "@noitra/execution";
import { z } from "zod";

const MODALITY_KINDS = ["text"] as const;
const MODALITY_PROFILE_DIGEST = digestJson({ schemaVersion: 1, modalityKinds: MODALITY_KINDS });

export type ExecutionTokenCalibrationObservationResultV1 =
  | { ok: false; reason: "REQUEST_PROOF_INVALID" | "ESTIMATE_MISMATCH" | "PROVIDER_USAGE_INVALID" | "OBSERVED_MODEL_UNVERIFIED" | "PROFILE_INVALID" | "OBSERVATION_INVALID" }
  | { ok: true; profile: TokenCounterProfile; observation: ProviderTokenUsageObservation };

/**
 * Pair a local count with a fenced, content-free provider usage receipt for
 * future empirical calibration. This function does not authorize routing or
 * claim that a sample is sufficient; persistence/read authority must still be
 * independently enforced by the database boundary.
 */
export function deriveExecutionTokenCalibrationObservationV1(input: {
  requestProof: unknown;
  routeRevision: string;
  apiSurface: "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1";
  estimate: unknown;
  providerUsage: unknown;
  observedModelMatchesRequest: boolean | null;
  observedAtUtc: string;
}): ExecutionTokenCalibrationObservationResultV1 {
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  if (!proof.success) return { ok: false, reason: "REQUEST_PROOF_INVALID" };
  const estimate = z.strictObject({
    schemaVersion: z.literal(1),
    assurance: z.literal("local_estimate_requires_calibration"),
    apiSurface: z.enum(["openai_chat_completions_sse_v1", "fireworks_chat_completions_sse_v1", "anthropic_messages_sse_v1", "xai_responses_sse_v1", "cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1", "openrouter_chat_completions_sse_v1", "groq_chat_completions_json_v1"]),
    requestedModelId: z.string().min(1).max(512),
    serializerRevision: z.literal(PROVIDER_REQUEST_SERIALIZER_REVISION_V1),
    tokenizerRevision: z.string().min(1).max(128),
    tokenizerMode: z.enum(["model_mapped_tiktoken", "cross_provider_proxy_tiktoken"]),
    modalities: z.tuple([z.literal("text")]),
    inputTokenEstimate: z.number().int().min(0).max(2_147_483_647),
    requestPayloadDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }).safeParse(input.estimate);
  if (!estimate.success || estimate.data.apiSurface !== input.apiSurface
    || estimate.data.requestedModelId !== proof.data.requestedModelId
    || estimate.data.requestPayloadDigest !== proof.data.requestPayloadDigest
    || estimate.data.serializerRevision !== PROVIDER_REQUEST_SERIALIZER_REVISION_V1

    || ((input.apiSurface === "anthropic_messages_sse_v1" || input.apiSurface === "fireworks_chat_completions_sse_v1" || input.apiSurface === "xai_responses_sse_v1" || input.apiSurface === "cohere_chat_v2_sse_v1" || input.apiSurface === "mistral_chat_completions_sse_v1" || input.apiSurface === "openrouter_chat_completions_sse_v1" || input.apiSurface === "groq_chat_completions_json_v1")
      && estimate.data.tokenizerMode !== "cross_provider_proxy_tiktoken")) {
    return { ok: false, reason: "ESTIMATE_MISMATCH" };
  }
  const usage = ProviderInputTokenUsageV1.safeParse(input.providerUsage);
  if (!usage.success || usage.data.attemptId !== proof.data.attemptId
    || !verifyProviderInputTokenUsageReceiptV1(usage.data)) return { ok: false, reason: "PROVIDER_USAGE_INVALID" };
  if (input.observedModelMatchesRequest !== true) return { ok: false, reason: "OBSERVED_MODEL_UNVERIFIED" };

  const profile: TokenCounterProfile = {
    schemaVersion: 1,
    providerId: proof.data.providerId,
    requestedModelId: proof.data.requestedModelId,
    // Deployment revisions pin the exact catalogued model deployment and are
    // the strongest revision identity currently carried by the send proof.
    modelRevision: proof.data.deploymentRevisionId,
    apiSurface: input.apiSurface,
    routeRevision: input.routeRevision,
    adapterRevision: proof.data.adapterRevision,
    serializerRevision: estimate.data.serializerRevision,
    tokenizerRevision: estimate.data.tokenizerRevision,
    modalityKinds: [...MODALITY_KINDS],
    modalityProfileDigest: MODALITY_PROFILE_DIGEST,
  };
  const verifiedProfile = TokenCounterProfileV1.safeParse(profile);
  if (!verifiedProfile.success || !z.iso.datetime().safeParse(input.observedAtUtc).success) {
    return { ok: false, reason: "PROFILE_INVALID" };
  }
  const profileDigest = digestJson(verifiedProfile.data);
  const observation = ProviderTokenUsageObservationV1.safeParse({
    observationId: proof.data.attemptId,
    attemptId: proof.data.attemptId,
    requestPayloadDigest: proof.data.requestPayloadDigest,
    sourceDigest: usage.data.sourceDigest,
    profileDigest,
    modalityProfileDigest: MODALITY_PROFILE_DIGEST,
    localInputTokenEstimate: estimate.data.inputTokenEstimate,
    providerReportedInputTokens: usage.data.inputTokens,
    observedAtUtc: input.observedAtUtc,
  });
  if (!observation.success) return { ok: false, reason: "OBSERVATION_INVALID" };
  return { ok: true, profile: verifiedProfile.data, observation: observation.data };
}

/** Compare only SHA-256 digests emitted by the provider adapter; model names stay out of persistence. */
export function observedExecutionModelMatchesRequestV1(input: {
  requestedModelId: string;
  observations: unknown;
}): boolean | null {
  const rows = z.array(z.unknown()).max(20_000).safeParse(input.observations);
  if (!rows.success || !z.string().min(1).max(512).safeParse(input.requestedModelId).success) return null;
  const expected = createHash("sha256").update(input.requestedModelId, "utf8").digest("hex");
  const observed: string[] = [];
  for (const row of rows.data) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
    const frame = (row as { frame?: unknown }).frame;
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) return null;
    const value = frame as { kind?: unknown; observedModelDigest?: unknown };
    if ((value.kind === "opened" || value.kind === "terminal") && value.observedModelDigest !== null) {
      if (typeof value.observedModelDigest !== "string" || !/^[0-9a-f]{64}$/u.test(value.observedModelDigest)) return null;
      observed.push(value.observedModelDigest);
    }
  }
  if (observed.length === 0) return null;
  return observed.every((digest) => digest === expected);
}
