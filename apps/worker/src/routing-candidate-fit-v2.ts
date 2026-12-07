import type { Pool } from "pg";
import { deriveRouteTokenFitEvidenceFromCalibrationV2, prepareRouteCandidateRequestV2 } from "@noitra/planning";
import type { RouteCandidateProjectionV1 } from "@noitra/planning";
import { PlanCandidateV1 } from "@noitra/contracts/v1";
import { readRoutingTokenFitCalibrationSourceV2 } from "./routing-token-calibration-source.js";

export type RoutingCandidateFitV2Result =
  | { ok: false; reason: "ROUTE_REQUEST_PREPARATION_FAILED" | "ROUTE_CALIBRATED_FIT_UNAVAILABLE"
      | "ROUTE_CONTEXT_LIMIT_UNCERTAIN" | "ROUTE_MODALITY_UNSUPPORTED"
      | "ROUTE_TOKENIZER_UNSUPPORTED" | "ROUTE_TOKENIZATION_FAILED" }
  | { ok: true; request: NonNullable<Extract<ReturnType<typeof prepareRouteCandidateRequestV2>, { ok: true }>["prepared"]>;
      fitEvidence: NonNullable<Extract<ReturnType<typeof deriveRouteTokenFitEvidenceFromCalibrationV2>, { ok: true }>["evidence"]> };

/**
 * Locally prepare a candidate request, read only its exact content-free calibration
 * stratum under the routing lease, and derive empirical fit evidence. This performs
 * no provider request and does not make the candidate dispatch eligible by itself.
 */
export async function deriveRoutingCandidateFitV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  candidate: RouteCandidateProjectionV1;
  plan: unknown;
  prompt: unknown;
  evaluatedAtUtc: string;
  dispatchDeadlineUtc: string;
}): Promise<RoutingCandidateFitV2Result> {
  const prepared = prepareRouteCandidateRequestV2({
    candidate: input.candidate,
    plan: input.plan,
    prompt: input.prompt,
  });
  if (!prepared.ok) {
    if (prepared.reason === "MODALITY_UNSUPPORTED") return { ok: false, reason: "ROUTE_MODALITY_UNSUPPORTED" };
    if (prepared.reason === "TOKENIZER_UNSUPPORTED") return { ok: false, reason: "ROUTE_TOKENIZER_UNSUPPORTED" };
    if (prepared.reason === "TOKENIZATION_FAILED") return { ok: false, reason: "ROUTE_TOKENIZATION_FAILED" };
    return { ok: false, reason: "ROUTE_REQUEST_PREPARATION_FAILED" };
  }
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!plan.success) return { ok: false, reason: "ROUTE_REQUEST_PREPARATION_FAILED" };
  const calibration = await readRoutingTokenFitCalibrationSourceV2({
    pool: input.pool,
    workerId: input.workerId,
    claim: input.claim,
    profile: prepared.prepared.tokenCounterProfile,
  });
  const fit = deriveRouteTokenFitEvidenceFromCalibrationV2({
    profile: calibration.profile,
    policy: calibration.policy,
    observations: calibration.observations,
    estimate: prepared.prepared.localEstimate,
    route: {
      planDigest: plan.data.digest,
      nodeId: input.candidate.nodeId,
      routeRevision: input.candidate.routeRevision,
      adapterRevision: input.candidate.adapterRevision!,
      deploymentRevisionId: input.candidate.deploymentRevisionId,
      outputTokenUpper: prepared.prepared.reservedOutputTokens,
      contextTokenLimit: input.candidate.contextWindowTokens,
      maxOutputTokens: input.candidate.maxOutputTokens,
    },
    evaluatedAtUtc: input.evaluatedAtUtc,
    dispatchDeadlineUtc: input.dispatchDeadlineUtc,
  });
  if (fit.ok) return { ok: true, request: prepared.prepared, fitEvidence: fit.evidence };
  if (fit.reason === "CONTEXT_LIMIT_UNCERTAIN") return { ok: false, reason: "ROUTE_CONTEXT_LIMIT_UNCERTAIN" };
  return { ok: false, reason: "ROUTE_CALIBRATED_FIT_UNAVAILABLE" };
}
