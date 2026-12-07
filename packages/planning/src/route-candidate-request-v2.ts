import { digestJson } from "@noitra/admission";
import { PlanCandidateV1 } from "@noitra/contracts/v1";
import type { RouteCandidateProjectionV1 } from "./route-candidate-projection.js";
import { ProviderTextPromptV1, buildProviderRequestPayloadV1, classifyProviderTextPromptV1,
  estimateProviderInputTokensLocallyV1, PROVIDER_REQUEST_MAX_BYTES_V1 } from "@noitra/execution";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);

export type PreparedRouteCandidateRequestV2 = {
  apiSurface: "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1";
  candidate: RouteCandidateProjectionV1;
  requestPayloadBytes: Uint8Array;
  requestPayloadDigest: string;
  requestPayloadByteLength: number;
  reservedOutputTokens: number;
  localEstimate: NonNullable<Extract<ReturnType<typeof estimateProviderInputTokensLocallyV1>, { ok: true }>["estimate"]>;
  tokenCounterProfile: {
    schemaVersion: 1;
    providerId: string;
    requestedModelId: string;
    modelRevision: string;
    apiSurface: string;
    routeRevision: string;
    adapterRevision: string;
    serializerRevision: string;
    tokenizerRevision: string;
    modalityKinds: ["text"];
    modalityProfileDigest: string;
  };
  tokenCounterProfileDigest: string;
};

export type PreparedRouteCandidateRequestResultV2 =
  | { ok: false; reason: "INPUT_INVALID" | "CANDIDATE_NOT_SOURCE_ELIGIBLE" | "PLAN_NODE_MISMATCH"
      | "PROMPT_DIGEST_MISMATCH" | "CLASSIFICATION_MISMATCH" | "OUTPUT_LIMIT_UNAVAILABLE"
      | "REQUEST_SERIALIZATION_FAILED" | "LOCAL_ESTIMATE_UNAVAILABLE"
      | "MODALITY_UNSUPPORTED" | "TOKENIZER_UNSUPPORTED" | "TOKENIZATION_FAILED" }
  | { ok: true; prepared: PreparedRouteCandidateRequestV2 };

/** Serialize and estimate an exact routed text prompt locally, before any provider request. */
export function prepareRouteCandidateRequestV2(input: {
  candidate: RouteCandidateProjectionV1;
  plan: unknown;
  prompt: unknown;
}): PreparedRouteCandidateRequestResultV2 {
  if (!input || typeof input !== "object") return { ok: false, reason: "INPUT_INVALID" };
  if (input.candidate.status !== "source_candidate" || input.candidate.adapterRevision === null) {
    return { ok: false, reason: "CANDIDATE_NOT_SOURCE_ELIGIBLE" };
  }
  const plan = PlanCandidateV1.safeParse(input.plan);
  const prompt = ProviderTextPromptV1.safeParse(input.prompt);
  if (!plan.success || !prompt.success || !Digest.safeParse(input.candidate.promptDigest).success
    || !Digest.safeParse(input.candidate.dataClassificationDigest).success
    || !z.uuid().safeParse(input.candidate.deploymentRevisionId).success
    || !z.uuid().safeParse(input.candidate.providerId).success) return { ok: false, reason: "INPUT_INVALID" };
  const node = plan.data.body.nodes.find((item) => item.id === input.candidate.nodeId);
  if (plan.data.digest !== digestJson(plan.data.body) || !node || node.kind !== "generate"
    || input.candidate.routeRevision.length === 0 || input.candidate.adapterRevision.length === 0) {
    return { ok: false, reason: "PLAN_NODE_MISMATCH" };
  }
  if (digestJson(prompt.data) !== input.candidate.promptDigest) return { ok: false, reason: "PROMPT_DIGEST_MISMATCH" };
  const classification = classifyProviderTextPromptV1(prompt.data);
  if (!classification.ok || classification.apiSurface !== null
    || classification.receipt.dataClassificationDigest !== input.candidate.dataClassificationDigest) {
    return { ok: false, reason: "CLASSIFICATION_MISMATCH" };
  }
  if (!Number.isSafeInteger(input.candidate.maxOutputTokens) || input.candidate.maxOutputTokens < 1
    || !Number.isSafeInteger(input.candidate.contextWindowTokens) || input.candidate.contextWindowTokens < 1) {
    return { ok: false, reason: "OUTPUT_LIMIT_UNAVAILABLE" };
  }
  const reservedOutputTokens = Math.min(node.limits.maxOutputTokens, input.candidate.maxOutputTokens);
  if (!Number.isSafeInteger(reservedOutputTokens) || reservedOutputTokens < 1) return { ok: false, reason: "OUTPUT_LIMIT_UNAVAILABLE" };
  const apiSurface = input.candidate.adapterRevision === "noitra.openai.chat-completions-sse.v1"
    ? "openai_chat_completions_sse_v1" as const
    : input.candidate.adapterRevision === "noitra.fireworks.chat-completions-sse.v1"
      ? "fireworks_chat_completions_sse_v1" as const
      : input.candidate.adapterRevision === "noitra.anthropic.messages-sse.v1"
        ? "anthropic_messages_sse_v1" as const
        : input.candidate.adapterRevision === "noitra.xai.responses-sse.v1"
          ? "xai_responses_sse_v1" as const
          : input.candidate.adapterRevision === "noitra.cohere.chat-v2-sse.v1" ? "cohere_chat_v2_sse_v1" as const
            : input.candidate.adapterRevision === "noitra.mistral.chat-completions-sse.v1" ? "mistral_chat_completions_sse_v1" as const
              : input.candidate.adapterRevision === "noitra.openrouter.chat-completions-sse.v1" ? "openrouter_chat_completions_sse_v1" as const : null;
  if (apiSurface === null) return { ok: false, reason: "CANDIDATE_NOT_SOURCE_ELIGIBLE" };
  const payload = buildProviderRequestPayloadV1({ schemaVersion: 1, apiSurface,
    requestedModelId: input.candidate.modelRequestId,
    reservedOutputTokens, maxOutputTokens: input.candidate.maxOutputTokens,
    maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1, prompt: prompt.data });
  if (!payload.ok) return { ok: false, reason: "REQUEST_SERIALIZATION_FAILED" };
  const estimate = estimateProviderInputTokensLocallyV1({ apiSurface,
    requestedModelId: input.candidate.modelRequestId, requestPayloadBytes: payload.bytes });
  if (!estimate.ok) {
    if (estimate.reason === "MODALITY_UNSUPPORTED") return { ok: false, reason: "MODALITY_UNSUPPORTED" };
    if (estimate.reason === "TOKENIZER_UNSUPPORTED") return { ok: false, reason: "TOKENIZER_UNSUPPORTED" };
    if (estimate.reason === "TOKENIZATION_FAILED") return { ok: false, reason: "TOKENIZATION_FAILED" };
    return { ok: false, reason: "LOCAL_ESTIMATE_UNAVAILABLE" };
  }
  const profileBody = {
    schemaVersion: 1 as const,
    providerId: input.candidate.providerId,
    requestedModelId: input.candidate.modelRequestId,
    modelRevision: input.candidate.deploymentRevisionId,
    apiSurface,
    routeRevision: input.candidate.routeRevision,
    adapterRevision: input.candidate.adapterRevision,
    serializerRevision: estimate.estimate.serializerRevision,
    tokenizerRevision: estimate.estimate.tokenizerRevision,
    modalityKinds: ["text"] as ["text"],
    modalityProfileDigest: digestJson({ schemaVersion: 1, modalityKinds: ["text"] }),
  };
  return {
    ok: true,
    prepared: {
      apiSurface,
      candidate: input.candidate,
      requestPayloadBytes: payload.bytes,
      requestPayloadDigest: payload.sha256,
      requestPayloadByteLength: payload.byteLength,
      reservedOutputTokens,
      localEstimate: estimate.estimate,
      tokenCounterProfile: profileBody,
      tokenCounterProfileDigest: digestJson(profileBody),
    },
  };
}
