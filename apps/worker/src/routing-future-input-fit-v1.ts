import { digestJson } from "@noitra/admission";
import { PlanCandidateV1 } from "@noitra/contracts/v1";
import { deriveFutureInputTokenFitEvidenceV1, type RouteCandidateProjectionV1 } from "@noitra/planning";
import { resolveLocalProviderTokenizerProfileV1 } from "@noitra/execution";
import type { Pool } from "pg";
import { readRoutingTokenFitCalibrationSourceV2 } from "./routing-token-calibration-source.js";

export type RoutingFutureInputFitV1Result =
  | { ok: false; reason: "INPUT_INVALID" | "TOKENIZER_UNSUPPORTED" | "CALIBRATION_UNAVAILABLE" }
  | { ok: true; tokenCounterProfile: Record<string, unknown>; tokenCounterProfileDigest: string;
      fitEvidence: NonNullable<Extract<ReturnType<typeof deriveFutureInputTokenFitEvidenceV1>, { ok: true }>["evidence"]> };

/** Derive a whole-plan future-input fit receipt under the current routing lease. */
export async function deriveRoutingFutureInputFitV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  candidate: RouteCandidateProjectionV1;
  plan: unknown;
  futureInputBound: unknown;
  evaluatedAtUtc: string;
}): Promise<RoutingFutureInputFitV1Result> {
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!plan.success || input.candidate.status !== "source_candidate" || !input.candidate.adapterRevision) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const node = plan.data.body.nodes.find((item) => item.id === input.candidate.nodeId);
  if (!node || node.kind !== "generate" || !node.inputs.some((item) => item.kind === "edge")
    || plan.data.digest !== digestJson(plan.data.body)) return { ok: false, reason: "INPUT_INVALID" };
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
  if (!apiSurface) return { ok: false, reason: "INPUT_INVALID" };
  const tokenizer = resolveLocalProviderTokenizerProfileV1({
    apiSurface, requestedModelId: input.candidate.modelRequestId,
  });
  if (!tokenizer.ok) return { ok: false, reason: tokenizer.reason === "TOKENIZER_UNSUPPORTED"
    ? "TOKENIZER_UNSUPPORTED" : "INPUT_INVALID" };
  const tokenCounterProfile = {
    schemaVersion: 1 as const,
    providerId: input.candidate.providerId,
    requestedModelId: input.candidate.modelRequestId,
    modelRevision: input.candidate.deploymentRevisionId,
    apiSurface,
    routeRevision: input.candidate.routeRevision,
    adapterRevision: input.candidate.adapterRevision,
    serializerRevision: tokenizer.serializerRevision,
    tokenizerRevision: tokenizer.tokenizerRevision,
    modalityKinds: ["text"] as ["text"],
    modalityProfileDigest: digestJson({ schemaVersion: 1, modalityKinds: ["text"] }),
  };
  const tokenCounterProfileDigest = digestJson(tokenCounterProfile);
  const calibration = await readRoutingTokenFitCalibrationSourceV2({
    pool: input.pool, workerId: input.workerId, claim: input.claim, profile: tokenCounterProfile,
  });
  const fit = deriveFutureInputTokenFitEvidenceV1({
    futureInputBound: input.futureInputBound,
    profile: calibration.profile,
    policy: calibration.policy,
    observations: calibration.observations,
    route: {
      apiSurface,
      requestedModelId: input.candidate.modelRequestId,
      deploymentRevisionId: input.candidate.deploymentRevisionId,
      routeRevision: input.candidate.routeRevision,
      adapterRevision: input.candidate.adapterRevision,
      reservedOutputTokens: Math.min(node.limits.maxOutputTokens, input.candidate.maxOutputTokens),
      maxOutputTokens: input.candidate.maxOutputTokens,
      contextWindowTokens: input.candidate.contextWindowTokens,
    },
    evaluatedAtUtc: input.evaluatedAtUtc,
  });
  if (!fit.ok) return { ok: false, reason: "CALIBRATION_UNAVAILABLE" };
  return { ok: true, tokenCounterProfile, tokenCounterProfileDigest, fitEvidence: fit.evidence };
}
